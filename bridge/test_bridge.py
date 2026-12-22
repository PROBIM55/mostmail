"""Protocol/state tests use synthetic data and never contact a mailbox."""
import email.policy
import email.utils
import json
import tempfile
import unittest
from email.message import EmailMessage
from email.parser import BytesParser
from pathlib import Path
from wbxml import encode,decode,n
from storage import Store
from server import Message,envelope_mime


class BridgeTests(unittest.TestCase):
    def test_codec_preserves_codepage_and_binary_mime(self):
        tree=n(0,5,n(17,10,n(17,6,text='4'),n(17,11,text=b'\xff\x00raw\r\n')),
               n(0,14,text='1'))
        root=decode(encode(tree))
        self.assertEqual(root.child(17,10).text(17,11),b'\xff\x00raw\r\n')
        self.assertEqual(root.text(0,14),'1')
        for bad in [b'',b'\x03\x01\x6a\x00\x45',b'\x03\x01\x6a\x00\x01']:
            with self.assertRaises(ValueError): decode(bad)

    def test_uids_survive_restart_deletion_and_account_isolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'state.db'
            store=Store(path)
            store.add_folder('boxa','INBOX','A');store.add_folder('boxb','INBOX','A')
            folder=store.folders('boxa')[0]
            item={'remote':'1','flags':[],'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':b'Subject: A\r\n\r\n'}
            store.apply(folder['id'],'key1',[item])
            original=store.rows(folder['id'])[0]['uid']
            store.apply(folder['id'],'key2',[dict(item,remote='2'),{'remote':'1','deleted':True}])
            self.assertEqual(store.rows(folder['id'])[0]['uid'],original+1)
            self.assertEqual(store.rows(store.folders('boxb')[0]['id']),[])
            validity=folder['validity'];store.db.close()
            again=Store(path)
            self.assertEqual(again.folder(folder['id'])['sync_key'],'key2')
            self.assertEqual(again.folder(folder['id'])['validity'],validity)
            self.assertEqual(again.rows(folder['id'])[0]['uid'],original+1)
            again.db.close()

    def test_mime_unicode_attachment_and_peek(self):
        msg=EmailMessage(policy=email.policy.SMTP)
        msg['Subject']='Проверка';msg['From']='a@example.com';msg['To']='b@example.com'
        msg.set_content('Текст');msg.add_attachment(b'\x00\xff\x13',maintype='application',
                                                   subtype='octet-stream',filename='чертёж.bin')
        raw=msg.as_bytes()
        row={'uid':9,'flags':'[]','date':'Thu, 19 Nov 2026 12:00:00 +0000'}
        wrapped=Message(raw,row)
        self.assertTrue(wrapped.isMultipart())
        self.assertEqual(wrapped.getUID(),9)
        self.assertEqual(wrapped.getFlags(),[])
        self.assertEqual(wrapped.getSubPart(1).part.get_payload(decode=True),b'\x00\xff\x13')
        self.assertEqual(wrapped.getFlags(),[])

    def test_smtp_envelope_retains_bcc_and_excludes_unrequested_recipient(self):
        raw=b'From: forged@example.com\r\nTo: a@example.com, unwanted@example.com\r\nSubject: hi\r\n\r\nbody'
        result=BytesParser(policy=email.policy.SMTP).parsebytes(
            envelope_mime(raw,['a@example.com','hidden@example.com'],'owner@example.com'))
        recipients={x[1] for x in email.utils.getaddresses(result.get_all('To',[])+result.get_all('Cc',[])+result.get_all('Bcc',[]))}
        self.assertEqual(recipients,{'a@example.com','hidden@example.com'})
        self.assertEqual(str(result['From']),'owner@example.com')


if __name__=='__main__': unittest.main()
