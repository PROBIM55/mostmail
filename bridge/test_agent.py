import json
import psutil
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import agent


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        content = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"method": content["method"]}).encode())


class LocalAgent(unittest.TestCase):
    def test_checks_owner_before_reading_the_token(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server, \
                patch.object(agent.win32cred, "CredRead", return_value={"CredentialBlob": "synthetic"}) as read:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                args = SimpleNamespace(port=server.server_port, app_exe=Path(__file__))
                with self.assertRaises(RuntimeError):
                    agent.request(args, "tools/list", {})
                read.assert_not_called()
                # A Windows venv launcher can differ from the running interpreter.
                args.app_exe = Path(psutil.Process().exe())
                result, _ = agent.request(args, "tools/list", {})
                self.assertEqual(result["method"], "tools/list")
                read.assert_called_once()
            finally:
                server.shutdown()
