import imaplib
import json
import ssl
import subprocess
import sys
import time
import unittest
import requests
from pathlib import Path
from server import ROOT


class WireTest(unittest.TestCase):
    def test_read_legacy_size_body_then_one_explicit_file(self):
        process=subprocess.Popen([sys.executable,str(Path(__file__).with_name('fixture_server.py')),
            '--lazy'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            ports=json.loads(process.stdout.readline())
            context=ssl.create_default_context(cafile=str(ROOT/'ca.pem'))
            with imaplib.IMAP4_SSL('127.0.0.1',ports['port'],ssl_context=context,timeout=5) as client:
                client.login('fixture','fixture-password')
                client.select('INBOX',readonly=True)
                validity=int(client.response('UIDVALIDITY')[1][0])
                status,parts=client.uid('FETCH','2','(UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (SUBJECT)])')
                self.assertEqual(status,'OK')
                self.assertNotIn(b'RFC822.SIZE',parts[0][0])
                self.assertIn(b'RFC822.SIZE',client.uid('FETCH','1','(UID RFC822.SIZE)')[1][0])
                self.assertEqual(client.uid('SEARCH',None,'LARGER','123')[0],'NO')
            url=f"https://127.0.0.1:{ports['contactsPort']}"
            spec=dict(email='first@example.test',folder='INBOX',validity=validity,uid=2)
            with requests.Session() as session:
                session.trust_env=False
                session.verify=str(ROOT/'ca.pem')
                def post(path,data):
                    return session.post(url+path,json=data,timeout=5)
                self.assertEqual(post('/body',spec).status_code,401)
                session.auth=('fixture','fixture-password')
                self.assertEqual(post('/body',dict(spec,email='second@example.test')).status_code,400)
                self.assertEqual(post('/body',dict(spec,validity=validity+1)).status_code,409)
                self.assertEqual(post('/body',dict(spec,uid=42)).status_code,409)
                body=post('/body',spec).json()
                self.assertEqual(body['body'],'<p>Текст</p>')
                self.assertEqual(body['attachments'][0]['size'],75_000_000)
                self.assertTrue(body['attachments'][1]['is_inline'])
                self.assertNotIn('second',json.dumps(body))
                self.assertEqual(post('/attachment',dict(spec,section='second')).status_code,409)
                selected=body['attachments'][1]['section']
                self.assertEqual(post('/attachment',dict(spec,section=selected)).content,b'abc')
        finally:
            process.terminate()
            out,err=process.communicate(timeout=10)
        self.assertEqual(out.strip(),'downloaded second')

    def test_slow_mime_releases_imap_and_finishes_in_cache(self):
        process=subprocess.Popen([sys.executable,str(Path(__file__).with_name('fixture_server.py')),
            '--slow-body'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            port=json.loads(process.stdout.readline())['port']
            context=ssl.create_default_context(cafile=str(ROOT/'ca.pem'))
            with imaplib.IMAP4_SSL('127.0.0.1',port,ssl_context=context,timeout=3) as client:
                client.login('fixture','fixture-password')
                client.select('INBOX',readonly=True)
                self.assertRaises(imaplib.IMAP4.error,client.uid,'FETCH','2','(UID BODY.PEEK[])')
                self.assertEqual(client.uid('FETCH','1','(UID BODY.PEEK[])')[0],'OK')
                time.sleep(0.8)
                self.assertEqual(client.uid('FETCH','2','(UID BODY.PEEK[])')[0],'OK')
        finally:
            process.terminate();process.wait(timeout=10)
            process.stdout.close();process.stderr.close()

    def test_full_mime_headers_parts_and_authentication(self):
        process=subprocess.Popen([sys.executable,str(Path(__file__).with_name('fixture_server.py'))],
            stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            ports=json.loads(process.stdout.readline())
            port=ports['port']
            context=ssl.create_default_context(cafile=str(ROOT/'ca.pem'))
            bad=imaplib.IMAP4_SSL('127.0.0.1',port,ssl_context=context,timeout=10)
            with self.assertRaises(imaplib.IMAP4.error): bad.login('fixture','wrong')
            bad.logout()
            client=imaplib.IMAP4_SSL('127.0.0.1',port,ssl_context=context,timeout=10)
            client.login('fixture','fixture-password')
            self.assertEqual(client.list()[0],'OK')
            self.assertEqual(client.select('INBOX',readonly=True)[0],'OK')
            self.assertEqual(client.response('UIDNEXT')[1],[b'2'])
            self.assertEqual(client.uid('SEARCH',None,'ALL')[1],[b'1'])
            for query in ['(UID FLAGS BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)])',
                          '(UID BODYSTRUCTURE)','(UID BODY.PEEK[])',
                          '(UID BODY.PEEK[1])','(UID BODY.PEEK[2])']:
                status,parts=client.uid('FETCH','1',query)
                self.assertEqual(status,'OK',query)
                self.assertEqual(client.noop()[0],'OK',query)
            self.assertEqual(client.uid('FETCH','1','(FLAGS)')[0],'OK')
            client.logout()
            url=f"https://127.0.0.1:{ports['contactsPort']}/contacts"
            with requests.Session() as session:
                session.trust_env=False
                session.verify=str(ROOT/'ca.pem')
                self.assertEqual(session.get(url,timeout=5).status_code,401)
                self.assertEqual(session.get(url,auth=('fixture','other-password'),timeout=5).status_code,401)
                for user, password, expected in (
                    ('fixture','fixture-password','one@example.test'),
                    ('fixture2','other-password','two@example.test'),
                    ('fixture','fixture-password','one@example.test'),
                ):
                    with session.get(url,auth=(user,password),headers={'Connection':'close'},timeout=5) as response:
                        self.assertEqual(response.status_code,200)
                        self.assertEqual([contact['email'] for contact in response.json()['contacts']],[expected])
        finally:
            process.terminate();process.wait(timeout=10)
            process.stdout.close();process.stderr.close()


if __name__=='__main__':unittest.main()
