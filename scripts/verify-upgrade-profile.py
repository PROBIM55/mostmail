"""Exercise upgrade persistence only on a disposable GitHub Windows runner."""
import json
import os
import sqlite3
import sys
from pathlib import Path

if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or sys.platform != "win32":
    raise SystemExit("Disposable Windows runners only")

db = Path(os.environ["APPDATA"]) / "mostmail-desktop" / "comail.db"
accounts = [(1, "first@example.test"), (2, "second@example.test")]
settings = dict(theme="carbon", accentColor="rose", undoSendSeconds=13, loadRemoteImages=False)
text = "Текст черновика перед обновлением"
attachment = db.parent / "upgrade-test.txt"
contents = "Unsent attachment".encode()
mode = sys.argv[1]
if mode not in {"prepare", "verify"}:
    raise SystemExit("Expected prepare or verify")

with sqlite3.connect(db.as_uri() + ("?mode=rw" if mode == "prepare" else "?mode=ro"), uri=True) as conn:
    if mode == "prepare":
        if conn.execute("SELECT 1 FROM accounts LIMIT 1").fetchone():
            raise SystemExit("Expected an empty profile")
        conn.executemany(
            """INSERT INTO accounts(id,email,provider,auth_kind,username,imap_host,imap_port,smtp_host,smtp_port,created_at)
               VALUES(?,?,'imap','password','fixture','127.0.0.1',1,'127.0.0.1',1,1)""",
            accounts,
        )
        conn.execute("INSERT OR REPLACE INTO app_settings VALUES('settings',?)", (json.dumps(settings),))
        conn.execute("""INSERT INTO messages(id,account_id,subject,date,is_draft,body_state,has_attachments)
                        VALUES(1,2,'Upgrade test',1,1,'cached',1)""")
        conn.execute("INSERT INTO drafts_meta(message_id) VALUES(1)")
        conn.execute("INSERT INTO message_bodies(message_id,text_body) VALUES(1,?)", (text,))
        with attachment.open("xb") as fp:
            fp.write(contents)
        conn.execute("""INSERT INTO attachments(message_id,filename,mime_type,size,file_path)
                        VALUES(1,?,'text/plain',?,?)""", (attachment.name, len(contents), str(attachment)))

    if conn.execute("SELECT id,email FROM accounts ORDER BY id").fetchall() != accounts:
        raise SystemExit("Mailboxes changed")
    current = json.loads(conn.execute("SELECT value FROM app_settings WHERE key='settings'").fetchone()[0])
    if any(current.get(k) != v for k, v in settings.items()):
        raise SystemExit("Settings changed")
    if conn.execute("""SELECT account_id,subject,text_body FROM messages
                       JOIN drafts_meta d ON messages.id=d.message_id
                       JOIN message_bodies b ON messages.id=b.message_id
                       WHERE is_draft=1""").fetchall() != [(2, "Upgrade test", text)]:
        raise SystemExit("Draft changed")
    if conn.execute("SELECT file_path FROM attachments WHERE message_id=1").fetchall() != [(str(attachment),)]:
        raise SystemExit("Attachment reference changed")
    if attachment.read_bytes() != contents:
        raise SystemExit("Attachment contents changed")
    if conn.execute("PRAGMA quick_check").fetchone() != ("ok",):
        raise SystemExit("SQLite consistency check failed")
print("Profile OK: two mailboxes, settings, draft text and attachment")
