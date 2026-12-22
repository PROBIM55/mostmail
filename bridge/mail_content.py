"""Read-only Exchange text and single-file access over authenticated loopback TLS."""
import hashlib
import hmac
import json
import mimetypes

from twisted.internet import threads
from twisted.web.server import NOT_DONE_YET

from address_books import AddressBooks
from eas import ProtocolError


def descriptors(parts):
    # Exchange can change file references on MOVE. Resolve the current handle
    # against the *selected message*, never accept a remote handle from a client.
    occurrences = {}
    for name, mime, size, cid, inline, handle in parts:
        name = name or None
        mime = mime or mimetypes.guess_type(name or "")[0] or "application/octet-stream"
        cid = cid or None
        key = (name, size, cid)
        occurrence = occurrences.get(key, 0)
        occurrences[key] = occurrence + 1
        identity = json.dumps([*key, occurrence]).encode()
        section = "exchange:" + hashlib.sha256(identity).hexdigest()
        yield {"section": section, "filename": name, "mime_type": mime,
               "size": size, "content_id": cid, "transfer_encoding": "binary",
               "is_inline": bool(inline and cid and mime.lower().startswith("image/"))}, handle


def locate(engine, spec):
    name = spec["folder"]
    # IMAP LIST may return a modified UTF-7 folder name.
    if name.isascii() and "&" in name:
        name = name.encode("ascii").decode("imap4-utf-7")
    folder = next((f for f in engine.store.folders(engine.key)
                   if f["remote"] in engine.visible_ids and f["name"] == name
                   and f["validity"] == spec["validity"]), None)
    if folder is None:
        raise LookupError("Folder changed")
    with engine.store.lock:
        row = engine.store.db.execute(
            "SELECT remote,uid FROM messages WHERE folder=? AND uid=? AND present=1",
            (folder["id"], spec["uid"])).fetchone()
    if row is None:
        raise LookupError("Message moved")
    return folder, dict(row)


def read_content(engine, spec, file=False):
    folder, row = locate(engine, spec)

    def verify():
        current, selected = locate(engine, spec)
        if current["id"] != folder["id"] or selected != row:
            raise LookupError("Message changed")

    def render():
        body, html, files, parent = engine.transport.content(folder, row)
        verify()
        parts = descriptors(files)
        if file:
            for meta, handle in parts:
                if hmac.compare_digest(meta["section"], spec["section"]):
                    if meta["size"] > 128 * 1024 * 1024:
                        raise ProtocolError("Attachment exceeds size limit")
                    data = engine.transport.attachment(handle)
                    verify()
                    return data
            raise LookupError("File not found")
        return json.dumps({"body": body, "html": html, "parent": parent,
                           "attachments": [meta for meta, _ in parts]},
                          ensure_ascii=False).encode("utf-8")

    if file:
        return render()
    key = (folder["id"], folder["validity"], row["remote"])
    return engine.content_reads.load(key, render)


class MailApi(AddressBooks):
    """Use the same mailbox authentication and TLS listener as contacts."""
    def render_POST(self, request):
        book = self.authenticated_book(request)
        if book is None:
            return b""
        if request.path not in (b"/body", b"/attachment"):
            request.setResponseCode(404)
            return b""
        engine = book.engine
        file = request.path == b"/attachment"
        try:
            raw = request.content.read(16385)
            if len(raw) > 16384:
                raise ValueError()
            spec = json.loads(raw)
            if (not isinstance(spec, dict) or not isinstance(spec.get("folder"), str)
                    or not isinstance(spec.get("email"), str)
                    or spec["email"].casefold() != engine.config["email"].casefold()
                    or any(type(spec.get(k)) is not int or not 0 < spec[k] < 2**32
                           for k in ("validity", "uid"))
                    or (file and (not isinstance(spec.get("section"), str)
                                  or not spec["section"].isascii()))):
                raise ValueError()
        except (ValueError, RecursionError):
            request.setResponseCode(400)
            return b""

        slot = book.file_slot

        def read():
            if file:
                # Reserve capacity for body and sync requests during file transfers.
                if not slot.acquire(blocking=False):
                    raise BlockingIOError()
                try:
                    return read_content(engine, spec, True)
                finally:
                    slot.release()
            return read_content(engine, spec)

        def complete(result):
            if request._disconnected:
                return
            request.setHeader(b"cache-control", b"no-store")
            request.setHeader(b"content-type", b"application/octet-stream" if file else b"application/json")
            request.setHeader(b"content-length", str(len(result)).encode())
            request.write(result)
            request.finish()

        def fail(failure):
            if not request._disconnected:
                request.setResponseCode(409 if failure.check(LookupError) else
                                        503 if failure.check(BlockingIOError) else 502)
                request.finish()

        threads.deferToThread(read).addCallbacks(complete, fail)
        return NOT_DONE_YET
