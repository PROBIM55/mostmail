"""Verified-HTTPS Exchange ActiveSync transport. No provisioning or remote wipe.

Protocol references: Microsoft MS-ASHTTP, MS-ASCMD and MS-ASWBXML, v14.1.
Credentials are supplied by the host, never persisted by this module.
"""
import base64
import uuid
import time
import requests
from requests.auth import HTTPBasicAuth
from wbxml import CONTROL_RESPONSE_LIMIT, encode, decode, n


class ProtocolError(RuntimeError):
    pass


MIME_LIMIT = 128 * 1024 * 1024
MIME_WIRE_LIMIT = MIME_LIMIT + 256 * 1024
MIME_PREFIX_LIMIT = 512 * 1024


class ActiveSync:
    def __init__(self, endpoint, username, password, device_id, device_type="MailSetup"):
        if not endpoint.startswith("https://"):
            raise ValueError("ActiveSync requires HTTPS")
        self.endpoint = endpoint
        self.username = username
        self.device_id = device_id
        self.device_type = device_type
        self.http = requests.Session()
        self.http.auth = HTTPBasicAuth(username, password)
        self.http.headers.update({"MS-ASProtocolVersion": "14.1",
                                  "User-Agent": "MostMail/1.0"})

    def command(self, cmd, tree, *, byte_limit=CONTROL_RESPONSE_LIMIT, deadline=90,
                timeout=(12, 75), mime_headers=False):
        # Never log request URLs (they contain usernames), WBXML or responses.
        expires = time.monotonic() + deadline
        with self.http.post(self.endpoint, params={"Cmd": cmd,
            "User": self.username, "DeviceId": self.device_id,
            "DeviceType": self.device_type}, data=encode(tree),
            headers={"Content-Type": "application/vnd.ms-sync.wbxml"},
            timeout=timeout, allow_redirects=False, stream=True) as response:
            if response.status_code != 200:
                raise ProtocolError(f"{cmd}: HTTP {response.status_code}")
            is_wbxml=response.headers.get("Content-Type", "").startswith("application/vnd.ms-sync.wbxml")
            data = bytearray()
            for chunk in response.iter_content(2048 if mime_headers else 64 * 1024):
                if chunk and not is_wbxml:
                    raise ProtocolError(f"{cmd}: unexpected response format")
                if len(data) + len(chunk) > byte_limit:
                    raise ProtocolError(f"{cmd}: response exceeds size limit")
                if time.monotonic() >= expires:
                    raise ProtocolError(f"{cmd}: response exceeded time limit after {len(data)} bytes")
                data.extend(chunk)
                if mime_headers and chunk:
                    try:
                        return decode(bytes(data), byte_limit=byte_limit, mime_headers=True)
                    except ValueError:
                        pass  # A partial WBXML node can span several chunks.
            if not data:
                return None
        return decode(bytes(data), byte_limit=byte_limit, mime_headers=mime_headers)

    def folders(self):
        key=getattr(self,'hierarchy_key','0')
        root = self.command("FolderSync", n(7, 0x16, n(7, 0x12, text=key)))
        if root is not None and root.text(7,0x0c)=='9' and key!='0':
            self.hierarchy_key='0';self.folder_cache={}
            return self.folders()
        if root is None or root.text(7, 0x0c) != "1":
            raise ProtocolError("FolderSync: status " + (root.text(7, 0x0c) if root else "empty"))
        changes = root.child(7, 0x0e)
        self.hierarchy_key=root.text(7,0x12,key)
        cache={} if key=='0' else getattr(self,'folder_cache',{}).copy()
        for change in changes.children if changes else []:
            identity=change.text(7,8)
            if change.tag==0x10:
                cache.pop(identity,None)
            elif change.tag in (0x0f,0x11):
                old=cache.get(identity,{})
                cache[identity]={"id":identity,"parent":change.text(7,9,old.get('parent','0')),
                    "name":change.text(7,7,old.get('name','')),
                    "type":int(change.text(7,10,str(old.get('type',0))))}
        self.folder_cache=cache
        return list(cache.values())

    def create_folder(self,name):
        root=self.command('FolderCreate',n(7,0x13,n(7,0x12,text=self.hierarchy_key),
            n(7,9,text='0'),n(7,7,text=name),n(7,10,text='12')))
        if root is None or root.text(7,12)!='1':
            raise ProtocolError('FolderCreate rejected')
        self.hierarchy_key=root.text(7,0x12)
        identity=root.text(7,8)
        self.folder_cache[identity]={'id':identity,'parent':'0','name':name,'type':12}
        return identity

    @staticmethod
    def options(mime=False):
        return n(0, 0x17,
            n(0, 0x18, text="0"),  # all mail, client controls paging
            n(0, 0x22, text="2" if mime else "0"),
            n(17, 5, n(17, 6, text="4" if mime else "2"),
              n(17, 7, text="5242880" if mime else "131072")))

    def sync(self, folder, key="0", commands=None, *, contacts=False, window_size=50):
        children = [n(0, 0x0b, text=key), n(0, 0x12, text=folder)]
        if key != "0":
            children.extend([n(0, 0x13, text="0" if commands else "1"), n(0, 0x15, text=str(window_size))])
            if not contacts:
                children.append(self.options())
        if commands:
            children.append(n(0, 0x16, *commands))
        root = self.command("Sync", n(0, 5, n(0, 0x1c, n(0, 0x0f, *children))))
        if root is None:
            return key, [], False
        collections = root.child(0, 0x1c)
        collection = collections.child(0, 0x0f) if collections else None
        status = collection.text(0, 0x0e) if collection else root.text(0, 0x0e)
        if status != "1":
            raise ProtocolError(f"Sync: status {status or 'missing'}")
        responses = collection.child(0, 6)
        if responses:
            for response in responses.children:
                if response.text(0, 0x0e) != "1":
                    raise ProtocolError("Sync mutation rejected")
        items = collection.child(0, 0x16)
        return (collection.text(0, 0x0b, key), items.children if items else [],
                collection.child(0, 0x14) is not None)

    def directory(self, query):
        root = self.command("Search", n(15, 5, n(15, 7,
            n(15, 8, text="GAL"), n(15, 9, text=query),
            n(15, 10, n(15, 11, text="0-19")))))
        response = root.child(15, 13) if root else None
        store = response.child(15, 7) if response else None
        if root is None or root.text(15, 12) != "1" or store is None or store.text(15, 12) != "1":
            raise ProtocolError("Exchange directory search unavailable")
        return [properties for result in store.all(15, 14)
                if (properties := result.child(15, 15)) is not None]

    def body(self, folder, server_id):
        # AirSyncBase BodyPreference 2 returns HTML plus attachment descriptors.
        # Never switch to MIME (4) on a partial or failed body response.
        root = self.command("ItemOperations", n(20, 5, n(20, 6,
            n(20, 7, text="Mailbox"), n(0, 18, text=folder), n(0, 13, text=server_id),
            n(20, 8, n(0, 34, text="0"),
              n(17, 5, n(17, 6, text="2"), n(17, 7, text="16777216"))))),
            deadline=45, timeout=(6, 30))
        props = self._fetch_properties(root)
        body = props.child(17, 10)
        if not body or body.text(17, 6) not in ("1", "2") or body.text(17, 13, "0") != "0":
            raise ProtocolError("Exchange did not return a complete text body")
        value = body.text(17, 11)
        if isinstance(value, bytes):
            value = value.decode("utf-8")
        attachments = props.child(17, 14)
        return value, body.text(17, 6) == "2", attachments.all(17, 15) if attachments else []

    @staticmethod
    def _fetch_properties(root):
        response = root.child(20, 14) if root else None
        fetch = response.child(20, 6) if response else None
        if not fetch or fetch.text(20, 13) != "1" or not fetch.child(20, 11):
            raise ProtocolError("Exchange item fetch rejected")
        return fetch.child(20, 11)

    def attachment(self, reference):
        if not reference:
            raise ProtocolError("Missing Exchange file reference")
        root = self.command("ItemOperations", n(20, 5, n(20, 6,
            n(20, 7, text="Mailbox"), n(17, 17, text=reference))),
            byte_limit=MIME_WIRE_LIMIT, deadline=480)
        props = self._fetch_properties(root)
        if not props.child(20, 12):
            raise ProtocolError("Exchange did not return the file")
        data = props.text(20, 12)
        # STR_I values are base64. OPAQUE values contain the binary itself.
        return data if isinstance(data, bytes) else base64.b64decode(b"".join(data.encode("ascii").split()), validate=True)

    def fetch(self, folder, server_id, *, headers_only=False):
        # Full MIME includes attachments, native encodings and Message-ID.
        limit = MIME_PREFIX_LIMIT if headers_only else MIME_WIRE_LIMIT
        timeout = (6, 10) if headers_only else (12, 60)
        truncation = MIME_PREFIX_LIMIT//2 if headers_only else MIME_LIMIT
        root = self.command("ItemOperations", n(20, 5, n(20, 6,
            n(20, 7, text="Mailbox"), n(0, 0x12, text=folder),
            n(0, 0x0d, text=server_id),
            n(20, 8, n(0, 0x22, text="2"),
              n(17, 5, n(17, 6, text="4"), n(17, 7, text=str(truncation)))))),
            byte_limit=limit, deadline=12 if headers_only else 480, timeout=timeout, mime_headers=headers_only)
        response = root.child(20, 0x0e) if root else None
        fetch = response.child(20, 6) if response else None
        if not fetch or fetch.text(20, 0x0d) != "1":
            raise ProtocolError("ItemOperations Fetch rejected")
        props = fetch.child(20, 0x0b)
        body = props.child(17, 0x0a) if props else None
        if not body or body.text(17, 6) != "4" or (not headers_only and body.text(17, 0x0d, "0") == "1"):
            raise ProtocolError("ItemOperations did not return complete MIME")
        data = body.text(17, 0x0b)
        data = data if isinstance(data, bytes) else data.encode("utf-8")
        if headers_only:
            split = data.find(b'\r\n\r\n')
            if split < 0:
                raise ProtocolError('ItemOperations did not return complete MIME headers')
            return data[:split+4]
        return data

    def send(self, raw, client_id=None):
        # Save exactly once on the Exchange server. Callers retain client_id
        # for retry deduplication. A timeout is indeterminate, never auto-retry.
        root = self.command("SendMail", n(21, 5,
            n(21, 0x11, text=client_id or uuid.uuid4().hex),
            n(21, 8), n(21, 0x10, text=raw)))
        if root is not None and root.text(21, 0x12) not in ("1","118"):
            raise ProtocolError("SendMail rejected")

    def move(self, server_id, source, target):
        root = self.command("MoveItems", n(5, 5, n(5, 6,
            n(5, 7, text=server_id), n(5, 8, text=source), n(5, 9, text=target))))
        response = root.child(5, 0x0a) if root else None
        if not response or response.text(5, 0x0b) != "3":
            raise ProtocolError("MoveItems rejected")
        return response.text(5, 0x0c)
