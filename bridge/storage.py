"""Durable bridge state. All SyncKey advances and item changes are atomic."""
import contextlib
import json
import secrets
import sqlite3
import threading


class Store:
    def __init__(self, path):
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS folders (
          id INTEGER PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL,
          remote TEXT NOT NULL, sync_key TEXT NOT NULL DEFAULT '0',
          validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1,
          UNIQUE(account,name));
        CREATE TABLE IF NOT EXISTS messages (
          folder INTEGER NOT NULL, remote TEXT NOT NULL, uid INTEGER NOT NULL,
          flags TEXT NOT NULL, date TEXT NOT NULL, headers BLOB NOT NULL,
          raw BLOB, present INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(folder,remote), UNIQUE(folder,uid));
        CREATE TABLE IF NOT EXISTS sends (
          account TEXT NOT NULL, digest TEXT NOT NULL, client_id TEXT NOT NULL,
          state TEXT NOT NULL, PRIMARY KEY(account,digest));
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        """)

    @contextlib.contextmanager
    def transaction(self):
        with self.lock:
            with self.db:
                yield self.db

    def folders(self, account):
        with self.lock:
            return [dict(x) for x in self.db.execute(
                'SELECT * FROM folders WHERE account=? AND id IN (SELECT MIN(id) FROM folders WHERE account=? GROUP BY remote) ORDER BY name', (account,account))]

    def get_meta(self,key):
        with self.lock:
            row=self.db.execute('SELECT value FROM metadata WHERE key=?',(key,)).fetchone()
            return json.loads(row[0]) if row else None

    def set_meta(self,key,value):
        with self.transaction() as db:
            db.execute('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                       (key,json.dumps(value)))

    def add_folder(self, account, name, remote):
        with self.transaction() as db:
            identity=db.execute('SELECT * FROM folders WHERE account=? AND remote=? ORDER BY id LIMIT 1',
                                (account,remote)).fetchone()
            if identity:
                collision=db.execute('SELECT id FROM folders WHERE account=? AND name=? AND id<>?',
                                     (account,name,identity['id'])).fetchone()
                if collision:
                    db.execute('UPDATE folders SET name=? WHERE id=?',('__retired__/'+str(collision['id']),collision['id']))
                db.execute('UPDATE folders SET name=? WHERE id=?',(name,identity['id']))
                return
            prior=db.execute('SELECT * FROM folders WHERE account=? AND name=?',(account,name)).fetchone()
            if prior and prior['remote']!=remote:
                db.execute('DELETE FROM messages WHERE folder=?',(prior['id'],))
                db.execute("UPDATE folders SET sync_key='0',next_uid=1,validity=? WHERE id=?",
                           (secrets.randbelow(2**31-2)+1,prior['id']))
            db.execute('INSERT OR IGNORE INTO folders(account,name,remote,validity) VALUES(?,?,?,?)',
                       (account, name, remote, secrets.randbelow(2**31-2)+1))
            db.execute('UPDATE folders SET remote=? WHERE account=? AND name=?', (remote,account,name))

    def folder(self, folder_id):
        with self.lock:
            return dict(self.db.execute('SELECT * FROM folders WHERE id=?', (folder_id,)).fetchone())

    def rows(self, folder_id, *, include_raw=True):
        fields = '*' if include_raw else 'folder,remote,uid,flags,date,headers,present'
        with self.lock:
            return [dict(x) for x in self.db.execute(
                f'SELECT {fields} FROM messages WHERE folder=? AND present=1 ORDER BY uid', (folder_id,))]

    def raw(self, folder_id, remote):
        with self.lock:
            row = self.db.execute('SELECT raw FROM messages WHERE folder=? AND remote=? AND present=1',
                                  (folder_id, remote)).fetchone()
            return row['raw'] if row else None

    def counts(self, folder_id):
        with self.lock:
            count, unread = self.db.execute(
                """SELECT COUNT(*), COALESCE(SUM(NOT EXISTS(
                       SELECT 1 FROM json_each(messages.flags) WHERE value=?)), 0)
                   FROM messages WHERE folder=? AND present=1""",
                ('\\Seen', folder_id)).fetchone()
            return count, unread

    def apply(self, folder_id, key, changes, authoritative=False):
        with self.transaction() as db:
            next_uid = db.execute('SELECT next_uid FROM folders WHERE id=?',(folder_id,)).fetchone()[0]
            alive={r['remote']:bool(r['present']) for r in db.execute('SELECT remote,present FROM messages WHERE folder=?',(folder_id,))}
            if authoritative:
                db.execute('UPDATE messages SET present=0 WHERE folder=?', (folder_id,))
            for item in changes:
                old = item['remote'] in alive
                if item.get('deleted'):
                    db.execute('UPDATE messages SET present=0 WHERE folder=? AND remote=?',
                               (folder_id,item['remote']))
                    alive[item['remote']]=False
                    continue
                if old:
                    if not alive.get(item['remote'],False):
                        db.execute('UPDATE messages SET uid=? WHERE folder=? AND remote=?',
                                   (next_uid,folder_id,item['remote']))
                        next_uid+=1
                    db.execute('UPDATE messages SET flags=?,date=?,headers=?,present=1 WHERE folder=? AND remote=?',
                        (json.dumps(item['flags']),item['date'],item['headers'],folder_id,item['remote']))
                    if item.get('raw') is not None:
                        db.execute('UPDATE messages SET raw=? WHERE folder=? AND remote=?',
                                   (item['raw'],folder_id,item['remote']))
                else:
                    db.execute('INSERT INTO messages(folder,remote,uid,flags,date,headers,raw) VALUES(?,?,?,?,?,?,?)',
                        (folder_id,item['remote'],next_uid,json.dumps(item['flags']),item['date'],item['headers'],item.get('raw')))
                    next_uid += 1
                alive[item['remote']]=True
            db.execute('UPDATE folders SET sync_key=?,next_uid=? WHERE id=?', (key,next_uid,folder_id))

    def cache_raw(self, folder_id, remote, raw, *, validity=None):
        split=raw.find(b'\r\n\r\n')
        if split<0: raise ValueError('MIME header delimiter missing')
        with self.transaction() as db:
            db.execute('''UPDATE messages SET raw=?,headers=? WHERE folder=? AND remote=? AND present=1
                AND (? IS NULL OR EXISTS(SELECT 1 FROM folders WHERE id=? AND validity=?))''',
                       (raw,raw[:split+4],folder_id,remote,validity,folder_id,validity))

    def flags(self, folder_id, remote, flags):
        with self.transaction() as db:
            db.execute('UPDATE messages SET flags=? WHERE folder=? AND remote=?',
                       (json.dumps(flags),folder_id,remote))

    def reset_folder(self,folder_id):
        with self.transaction() as db:
            db.execute('DELETE FROM messages WHERE folder=?',(folder_id,))
            db.execute("UPDATE folders SET sync_key='0',next_uid=1,validity=? WHERE id=?",
                       (secrets.randbelow(2**31-2)+1,folder_id))

    def moved(self,source,row,target,remote):
        with self.transaction() as db:
            next_uid=db.execute('SELECT next_uid FROM folders WHERE id=?',(target['id'],)).fetchone()[0]
            prior=db.execute('SELECT * FROM messages WHERE folder=? AND remote=?',(target['id'],remote)).fetchone()
            if prior:
                uid=prior['uid'] if prior['present'] else next_uid
                db.execute('UPDATE messages SET uid=?,flags=?,date=?,headers=?,raw=?,present=1 WHERE folder=? AND remote=?',
                    (uid,row['flags'],row['date'],row['headers'],row['raw'],target['id'],remote))
            else:
                db.execute('INSERT INTO messages(folder,remote,uid,flags,date,headers,raw) VALUES(?,?,?,?,?,?,?)',
                    (target['id'],remote,next_uid,row['flags'],row['date'],row['headers'],row['raw']))
            if not prior or not prior['present']:
                db.execute('UPDATE folders SET next_uid=next_uid+1 WHERE id=?',(target['id'],))
            db.execute('UPDATE messages SET present=0 WHERE folder=? AND remote=?',(source['id'],row['remote']))
