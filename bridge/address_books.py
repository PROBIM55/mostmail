"""Read-only personal contacts and directory search for each Exchange mailbox."""
import email.utils
import hmac
import json
import threading
import time

from exchangelib.errors import ErrorNameResolutionNoResults
from twisted.internet import threads
from twisted.web.resource import Resource
from twisted.web.server import NOT_DONE_YET, Site

from eas import ProtocolError
from transports import EasTransport, EwsTransport


def address(value, name):
    if not isinstance(value, str):
        return None
    addr = email.utils.parseaddr(value.removeprefix("SMTP:"))[1].strip()
    if addr.count("@") != 1 or not all(addr.split("@")) or any(c.isspace() for c in addr):
        return None
    return {"email": addr, "name": name.strip() if name else None}


def unique(items):
    return list({item["email"].casefold(): item for item in items if item}.values())


def eas_contact(item):
    name = item.text(1, 0x1E) or " ".join(
        item.text(1, tag) for tag in (0x1F, 0x2A, 0x29) if item.text(1, tag))
    return unique(address(item.text(1, tag), name) for tag in (0x1B, 0x1C, 0x1D))


class AddressBook:
    def __init__(self, engine):
        self.engine = engine
        self.file_slot = threading.BoundedSemaphore(1)
        self.lock = threading.Lock()
        self.transport = None
        self.snapshot = None
        self.snapshot_time = 0
        self.in_request = False

    def read(self, query):
        with self.lock:
            if self.transport is None:
                e = self.engine
                transport = EwsTransport if e.config["protocol"] == "ews" else EasTransport
                self.transport = transport(e.key, e.config["deviceId"], e.store)
            if query:
                return self.directory(query)
            if self.snapshot is None or time.monotonic() - self.snapshot_time > 300:
                self.snapshot = self.personal()
                self.snapshot_time = time.monotonic()
            return self.snapshot

    def personal(self):
        if isinstance(self.transport, EwsTransport):
            contacts = self.transport.account.contacts
            return unique(address(entry.email, item.display_name)
                          for folder in (contacts, *contacts.walk())
                          for item in folder.all().only("display_name", "email_addresses")
                          for entry in (item.email_addresses or []))

        store = self.engine.store
        hierarchy = store.get_meta(self.engine.key + ".hierarchy") or {}
        if "folders" not in hierarchy:
            raise ProtocolError("Contacts hierarchy is not available yet")
        client = self.transport.client
        snapshots = store.get_meta(self.engine.key + ".address_books") or {}
        updated = {}
        for folder_id, folder in hierarchy["folders"].items():
            if folder["type"] not in (9, 14):
                continue
            previous = snapshots.get(folder_id) or {}
            try:
                updated[folder_id] = self.sync_contacts(client, folder_id, previous)
            except ProtocolError as error:
                if str(error) != "Sync: status 3" or not previous:
                    raise
                updated[folder_id] = self.sync_contacts(client, folder_id, {})
        store.set_meta(self.engine.key + ".address_books", updated)
        return unique(addr for book in updated.values() for items in book["items"].values() for addr in items)

    @staticmethod
    def sync_contacts(client, folder_id, previous):
        key = previous.get("key", "0")
        items = previous.get("items", {}).copy()
        if key == "0":
            key, _, _ = client.sync(folder_id, contacts=True)
            if key == "0":
                raise ProtocolError("Exchange did not initialize contacts")
        for _ in range(200):
            key, changes, more = client.sync(folder_id, key, contacts=True)
            for change in changes:
                identity = change.text(0, 0x0D)
                data = change.child(0, 0x1D)
                if identity and change.tag in (9, 0x21):
                    items.pop(identity, None)
                elif identity and data is not None:
                    items[identity] = eas_contact(data)
            if not more:
                return {"key": key, "items": items}
        raise ProtocolError("Exchange contacts did not finish paging")

    def directory(self, query):
        if isinstance(self.transport, EwsTransport):
            try:
                rows = list(self.transport.account.protocol.resolve_names([query], search_scope="ActiveDirectory"))
            except ErrorNameResolutionNoResults:
                return []
            return unique(address(row.email_address, row.name) for row in rows
                          if not isinstance(row, Exception) and row.routing_type in (None, "SMTP"))[:20]
        return unique(address(item.text(16, 15), item.text(16, 5))
                      for item in self.transport.client.directory(query))


class AddressBooks(Resource):
    isLeaf = True

    def __init__(self, engines):
        super().__init__()
        self.books = {username: AddressBook(engine) for username, engine in engines.items()}

    def authenticated_book(self, request):
        book = self.books.get(request.getUser().decode("ascii", errors="replace"))
        if book is None or not hmac.compare_digest(
            request.getPassword(), book.engine.config["token"].encode()
        ):
            request.setResponseCode(401)
            return None
        return book

    def render_GET(self, request):
        book = self.authenticated_book(request)
        if book is None:
            return b""
        if request.path != b"/contacts":
            request.setResponseCode(404)
            return b""
        query = request.args.get(b"q", [b""])[0].decode("utf-8", errors="replace").strip()
        if query and not 3 <= len(query) <= 80:
            request.setResponseCode(400)
            return b""
        if book.in_request:
            request.setResponseCode(503)
            return b""
        book.in_request = True

        def complete(result):
            book.in_request = False
            if request._disconnected:
                return
            request.setHeader(b"cache-control", b"no-store")
            request.setHeader(b"content-type", b"application/json; charset=utf-8")
            request.write(json.dumps({"email": book.engine.config["email"], "contacts": result}).encode())
            request.finish()

        def fail(_failure):
            book.in_request = False
            if not request._disconnected:
                request.setResponseCode(502)
                request.finish()

        threads.deferToThread(book.read, query).addCallbacks(complete, fail)
        return NOT_DONE_YET


class AddressBookSite(Site):
    def acceptableProtocols(self):
        # The loopback API only needs HTTP/1.1. Skip Twisted's per-connection
        # ALPN mutation of the shared OpenSSL context after it has been used.
        return []
