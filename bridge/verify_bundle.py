"""Test the shipped binary and TLS support with an isolated profile."""
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import imaplib
import json
import secrets
import smtplib
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import requests
import win32crypt
from wbxml import decode, encode, n


class TestExchange(BaseHTTPRequestHandler):
    """Local synthetic ActiveSync endpoint, only folder and item discovery."""
    def log_message(self, *args):
        pass

    def do_POST(self):
        query = parse_qs(urlsplit(self.path).query)
        login = query["User"][0]
        body = decode(self.rfile.read(int(self.headers["Content-Length"])))
        if query["Cmd"] == ["FolderSync"]:
            def folder(name, kind):
                return n(7, 15, n(7, 8, text=name), n(7, 7, text=name), n(7, 10, text=kind))
            reply = n(7, 22, n(7, 12, text="1"), n(7, 18, text="1"),
                      n(7, 14, folder("inbox", "2"), folder("contacts", "9")))
        elif query["Cmd"] == ["Sync"]:
            collection = body.child(0, 28).child(0, 15)
            changes = []
            if collection.text(0, 18) == "contacts":
                changes = [n(0, 7, n(0, 13, text="contact1"),
                             n(0, 29, n(1, 27, text=login+"-contact@example.test")))]
            reply = n(0, 5, n(0, 28, n(0, 15, n(0, 14, text="1"), n(0, 11, text="2"),
                                             n(0, 22, *changes))))
        else:
            self.send_error(403)
            return
        data = encode(reply)
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.ms-sync.wbxml")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def verify(exe, profile):
    host = "127.0.0.1"
    root = Path(profile) / "MostMailDesktop" / "Exchange"
    ca = str(root / "ca.pem")
    env = dict(os.environ, LOCALAPPDATA=profile, REQUESTS_CA_BUNDLE=ca, NO_PROXY="*")
    context = ssl.create_default_context(cafile=ca)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    # Only the disposable fixture key is used here.
    with tempfile.TemporaryDirectory(dir=profile) as tmp:
        path = Path(tmp) / "fixture.pem"
        path.write_bytes(win32crypt.CryptUnprotectData((root/"server-key.dpapi").read_bytes(),
                                                       None, None, None, 0)[1])
        tls.load_cert_chain(root/"server.pem", path)
    with ThreadingHTTPServer((host, 0), TestExchange) as server, requests.Session() as http:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        http.trust_env = False
        http.verify = ca
        url = "https://127.0.0.1:27994/"
        process = subprocess.Popen([exe, "serve"], stdin=subprocess.PIPE, env=env)
        try:
            def select(keys):
                process.stdin.write((json.dumps(keys)+"\n").encode())
                process.stdin.flush()
                for _ in range(150):
                    if process.poll() is not None:
                        raise RuntimeError("Adapter exited or local test ports already in use")
                    if all((root/(k+".ready")).exists() == (k in keys) for k in profiles):
                        return
                    time.sleep(0.1)
                raise RuntimeError("Mailbox update timed out")

            # Start with an empty service, then add and remove accounts live.
            profiles = {}
            for login in ("one", "two"):
                args = dict(protocol="eas", server="https://127.0.0.1:"+str(server.server_port),
                            email=login+"@example.test", username=login, password=secrets.token_hex())
                result = subprocess.run([exe, "configure"], input=json.dumps(args).encode(),
                                        env=env, capture_output=True, check=True, timeout=60)
                data = json.loads(result.stdout)
                if "error" in data:
                    raise RuntimeError("Test mailbox refused: "+data["error"])
                key = data["key"]
                auth = ("mostmail-"+key, data["token"])
                profiles[key] = auth
                select(list(profiles))
                with imaplib.IMAP4_SSL(host, 27993, ssl_context=context, timeout=8) as client:
                    client.login(*auth)
                    assert client.noop()[0] == "OK"
                with smtplib.SMTP(host, 27587, timeout=8) as smtp:
                    smtp.starttls(context=context)
                    smtp.login(*auth)
                    assert smtp.noop()[0] == 250
                response = http.get(url+"contacts", auth=auth, timeout=8)
                response.raise_for_status()
                assert response.json()["contacts"][0]["email"] == login+"-contact@example.test"
                spec = dict(email=args["email"], folder="INBOX", uid=99, validity=42, section="test")
                for route in ("body", "attachment"):
                    assert http.post(url+route, auth=auth, json=spec, timeout=8).status_code == 409
            a, b = profiles.values()
            assert http.get(url+"contacts", auth=(a[0], b[1]), timeout=8).status_code == 401
            select([list(profiles)[1]])
            assert http.get(url+"contacts", auth=a, timeout=8).status_code == 401
            assert http.get(url+"contacts", auth=b, timeout=8).status_code == 200
            select([])
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise
            finally:
                server.shutdown()
        assert process.returncode == 0


with tempfile.TemporaryDirectory() as profile:
    child = subprocess.run([str(Path(sys.argv[1]).resolve()),'check'],capture_output=True,
        env=dict(os.environ,LOCALAPPDATA=profile),timeout=75)
    if child.returncode or child.stdout.strip()!=b'ready':
        sys.stderr.buffer.write(child.stderr[-2000:])
        raise SystemExit(1)
    print("Standalone Exchange helper and loopback TLS verified.")
    verify(str(Path(sys.argv[1]).resolve()), profile)
    print("Two test profiles, live reconfiguration, contacts, IMAP, SMTP and content verified.")
