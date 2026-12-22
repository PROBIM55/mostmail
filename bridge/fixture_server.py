"""Synthetic wire-test server. No Exchange transport or real mailbox access."""
import json
import sys
import time
from email.message import EmailMessage
from types import SimpleNamespace
import tempfile
from pathlib import Path
import server
from server import ContentReads,reactor,protocol,ssl,ImapServer,ROOT,unprotect
from storage import Store
from address_books import AddressBookSite
from mail_content import MailApi

tmp=tempfile.TemporaryDirectory()
store=Store(Path(tmp.name)/'cache.db')
store.add_folder('fixture','INBOX','fixture-folder')
folder=store.folders('fixture')[0]
msg=EmailMessage()
msg['Subject']='Кириллица';msg['From']='a@example.com';msg['To']='b@example.com'
msg['Date']='Thu, 19 Nov 2026 12:00:00 +0000'
msg['Received']='by first.example.com';msg['Received']='by second.example.com'
msg.set_content('Проверка текста')
msg.add_attachment(b'\x00\xff\x13binary',maintype='application',subtype='octet-stream',filename='test.bin')
import email.policy
raw=msg.as_bytes(policy=email.policy.SMTP)
store.apply(folder['id'],'key',[{'remote':'item','flags':[],'date':msg['Date'],
    'headers':raw[:raw.find(b'\r\n\r\n')+4],'raw':raw}])
# The cache remains usable while the upstream server is warming up/offline.
engine=SimpleNamespace(key='fixture',store=store,config={'token':'fixture-password','email':'first@example.test'},ready=False,error=None,
                       visible_ids={'fixture-folder'})
engine.content_reads=ContentReads()
if '--lazy' in sys.argv:
    store.apply(folder['id'],'extra',[{'remote':'uncached','flags':[],'date':msg['Date'],
        'headers':raw[:raw.find(b'\r\n\r\n')+4]}])
    def content(folder,row):
        return ('<p>Текст</p>', True, [
            ('чертёж.pdf','application/pdf',75_000_000,None,False,'never'),
            ('photo.png','image/png',3,'cid',True,'second')],None)
    def file(handle):
        if handle!='second':raise AssertionError('Unrequested file')
        print('downloaded second',flush=True)
        return b'abc'
    engine.transport=SimpleNamespace(content=content,attachment=file)
if '--slow-body' in sys.argv:
    server.BODY_REPLY_TIMEOUT=0.2
    store.apply(folder['id'],'slow-key',[{'remote':'slow','flags':[],'date':msg['Date'],
        'headers':raw[:raw.find(b'\r\n\r\n')+4]}])
    def slow_raw(folder,row):
        time.sleep(0.8)
        return raw
    engine.transport=SimpleNamespace(raw=slow_raw)
    engine.content_reads=ContentReads()
factory=protocol.Factory();factory.protocol=ImapServer;factory.engines={'fixture':engine}
context=ssl.PrivateCertificate.loadPEM((ROOT/'server.pem').read_bytes()+unprotect(ROOT/'server-key.dpapi')).options()
listener=reactor.listenSSL(0,factory,context,interface='127.0.0.1')
books=MailApi({'fixture':engine,'fixture2':SimpleNamespace(config={'token':'other-password','email':'second@example.test'})})
books.books['fixture'].read=lambda query:[{'name':'First book','email':'one@example.test'}]
books.books['fixture2'].read=lambda query:[{'name':'Second book','email':'two@example.test'}]
http_listener=reactor.listenSSL(0,AddressBookSite(books),context,interface='127.0.0.1')
print(json.dumps({'port':listener.getHost().port,'contactsPort':http_listener.getHost().port}),flush=True)
reactor.callLater(60,reactor.stop)
reactor.run()
