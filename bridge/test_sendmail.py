"""ComposeMail tokens pinned to Microsoft's MS-ASWBXML code-page 21 table."""
import unittest
from eas import ActiveSync,ProtocolError
from wbxml import decode,encode,n

class FakeResponse:
    status_code=200
    headers={'Content-Type':'application/vnd.ms-sync.wbxml'}

    def __init__(self,body): self.body=body
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def iter_content(self,size):
        yield self.body

class FakeHttp:
    def __init__(self,response=b''):
        self.calls=[];self.response=response
    def post(self,*args,**kwargs):
        self.calls.append(kwargs)
        return FakeResponse(self.response)

class SendMailTests(unittest.TestCase):
    def client(self,response=b''):
        client=ActiveSync('https://exchange.example.com/Microsoft-Server-ActiveSync',
                          'synthetic-user','synthetic-password','existing-device')
        client.http=FakeHttp(response)
        return client
    def test_request_uses_mime_token_not_instanceid_and_preserves_bytes(self):
        client=self.client();mime=b'From: a@example.com\r\nTo: b@example.com\r\n\r\n\x00\xffbinary'
        client.send(mime,'retained-client-id')
        request=client.http.calls[0]
        self.assertEqual(request['params']['Cmd'],'SendMail')
        tree=decode(request['data'])
        self.assertEqual((tree.page,tree.tag),(21,0x05))
        self.assertEqual(tree.text(21,0x11),'retained-client-id')
        self.assertIsNotNone(tree.child(21,0x08))
        self.assertEqual(tree.text(21,0x10),mime)
        self.assertIsNone(tree.child(21,0x0f))
    def test_previously_sent_is_success_and_rejection_is_not(self):
        self.client(encode(n(21,0x05,n(21,0x12,text='118')))).send(b'mime','same-id')
        with self.assertRaises(ProtocolError):
            self.client(encode(n(21,0x05,n(21,0x12,text='102')))).send(b'mime','same-id')

    def test_response_is_bounded_before_decode(self):
        client=self.client(encode(n(21,0x05,n(21,0x12,text='1'))))
        with self.assertRaisesRegex(ProtocolError,'response exceeds size limit'):
            client.command('SendMail',n(21,5),byte_limit=4)
        self.assertTrue(client.http.calls[0]['stream'])

    def test_headers_can_be_read_from_a_partial_large_mime_response(self):
        headers=b'Message-ID: <original@example.test>\r\nSubject: test\r\n\r\n'
        payload=headers+b'a'*1000
        reply=encode(n(20,5,n(20,0x0e,n(20,6,n(20,0x0d,text='1'),
            n(20,0x0b,n(17,0x0a,n(17,6,text='4'),n(17,0x0b,text=payload)))))))
        cut=reply.index(headers)+len(headers)
        client=self.client(reply[:cut])
        self.assertEqual(client.fetch('inbox','item',headers_only=True),headers)
        with self.assertRaises(ValueError): client.fetch('inbox','item')

if __name__=='__main__':unittest.main()
