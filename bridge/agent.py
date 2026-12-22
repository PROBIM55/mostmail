"""Local MCP client. Authentication stays in Windows Credential Manager.

Examples: agent.py list_accounts, agent.py search_emails --args-json '{...}'.
The application's MCP permissions apply to every call.
"""
import argparse
import json
import http.client
import os
from pathlib import Path
import psutil
import win32cred


def request(args, method, params, session=None):
    connection = http.client.HTTPConnection("127.0.0.1", args.port, timeout=90)
    try:
        # Inspect the established connection before reading the bearer token.
        # No proxies, HTTP redirects or implicit reconnects.
        connection.connect()
        connection.auto_open = False
        remote = connection.sock.getpeername()
        local = connection.sock.getsockname()
        owner = next((c.pid for c in psutil.net_connections(kind="tcp4")
                      if c.laddr == remote and c.raddr == local and c.status == psutil.CONN_ESTABLISHED), None)
        if not owner or not args.app_exe.samefile(psutil.Process(owner).exe()):
            raise RuntimeError("The MCP connection is not owned by the selected MostMail installation")
        secret = win32cred.CredRead("0:mcp_token.mostmail-desktop", win32cred.CRED_TYPE_GENERIC)["CredentialBlob"]
        token = secret.decode("utf-16le") if isinstance(secret, bytes) else secret
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream"}
        if session:
            headers["Mcp-Session-Id"] = session
        body = {"jsonrpc": "2.0", "id": 1 if method == "initialize" else 2,
                "method": method, "params": params}
        connection.request("POST", "/mcp", json.dumps(body), headers)
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"MCP returned HTTP {response.status}")
        return json.load(response), response.getheader("Mcp-Session-Id")
    finally:
        connection.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tool',help='MCP tool name, or tools for catalogue')
    parser.add_argument('--args-json',default='{}')
    parser.add_argument('--port', type=int, default=47823)
    parser.add_argument('--app-exe', type=Path,
                        default=Path(os.environ["LOCALAPPDATA"]) / "MostMail" / "comail.exe")
    args=parser.parse_args()
    _, session = request(args, "initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                                            "clientInfo": {"name": "mostmail-local-agent", "version": "1.0"}})
    response, _ = request(args, 'tools/list' if args.tool == 'tools' else 'tools/call',
                          {} if args.tool == 'tools' else {'name':args.tool,'arguments':json.loads(args.args_json)},
                          session)
    print(json.dumps(response,ensure_ascii=False,indent=2))


if __name__=='__main__':
    import sys
    sys.stdout.reconfigure(encoding='utf-8')
    main()
