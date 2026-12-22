import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from requests import ConnectTimeout

from eas import ProtocolError, n
from server import ContentReads, Engine
from storage import Store
from transports import EasTransport
from twisted.mail.imap4 import MailboxException


class MailboxRecoveryTests(unittest.TestCase):
    def test_slow_body_does_not_block_a_different_message_or_fetch_twice(self):
        reads=ContentReads()
        entered=threading.Event()
        release=threading.Event()
        result=[]

        def slow():
            entered.set()
            if not release.wait(5):
                raise TimeoutError('Fixture timed out')
            return b'large message'

        worker=threading.Thread(target=lambda:result.append(reads.load('large',slow)))
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            with self.assertRaisesRegex(MailboxException,'already running'):
                reads.load('large',lambda:self.fail('Duplicate Exchange request'))
            self.assertEqual(reads.load('small',lambda:b'small message'),b'small message')
        finally:
            release.set()
            worker.join(5)
        self.assertEqual(result,[b'large message'])
        self.assertFalse(reads.delayed())

    def test_body_failure_backoff_and_health_are_local_to_the_message(self):
        reads=ContentReads()

        def reject():
            raise ProtocolError('Fixture rejected by Exchange')

        with patch('server.time.monotonic',return_value=10) as clock:
            with self.assertRaises(ProtocolError):
                reads.load('failed',reject)
            self.assertTrue(reads.delayed())
            with self.assertRaises(MailboxException):
                reads.load('failed',lambda:self.fail('Retried before backoff expired'))
            self.assertEqual(reads.load('healthy',lambda:b'ok'),b'ok')
            clock.return_value=71
            self.assertFalse(reads.delayed())
            self.assertEqual(reads.load('failed',lambda:b'recovered'),b'recovered')

    def test_oversize_mime_does_not_block_next_mail_or_lose_flags(self):
        class Fixture:
            def __init__(self):
                self.keys = []
                self.body_requests = []

            def sync(self, folder, key='0', *, window_size=50):
                self.keys.append(key)
                messages = [n(0, 7, n(0, 13, text=id_), n(0, 29,
                    n(2, 0x14, text='A synthetic message'), n(2, 0x15, text='1')))
                    for id_ in ('oversize', 'next')]
                if key == '0':
                    return 'initial', [], False
                if key == 'initial':
                    return 'first-page', messages, True
                return 'complete', [], False

            def fetch(self, folder, id_, *, headers_only=False):
                self.body_requests.append((id_,headers_only))
                head=f'Message-ID: <{id_}@example.test>\r\n\r\n'.encode()
                return head if headers_only else head+b'body'

        store=Store(':memory:')
        store.add_folder('boxb', 'INBOX', 'synthetic-inbox')
        folder=store.folders('boxb')[0]
        transport=EasTransport.__new__(EasTransport)
        transport.client=Fixture()
        transport.store=store
        with patch('transports.time.monotonic',side_effect=[0, 9]):
            transport.refresh(folder)
        self.assertEqual(transport.client.body_requests, [('oversize',True),('next',True)])
        self.assertEqual(store.folder(folder['id'])['sync_key'], 'first-page')
        transport.refresh(store.folder(folder['id']))
        rows=store.rows(folder['id'])
        self.assertEqual(transport.client.keys, ['0', 'initial', 'first-page'])
        self.assertEqual(store.folder(folder['id'])['sync_key'], 'complete')
        self.assertEqual([row['uid'] for row in rows], [1, 2])
        self.assertIsNone(rows[0]['raw'])
        self.assertIn(b'<oversize@example.test>', rows[0]['headers'])
        self.assertIn('\\Seen', json.loads(rows[0]['flags']))
        self.assertIn(b'<next@example.test>', rows[1]['headers'])

    def test_network_recovery_reports_inbox_independently_of_folders(self):
        class Fixture:
            offline=True

            def __init__(self, *args): pass

            def folders(self):
                return [('INBOX', 'inbox'), ('Archive', 'archive')]

            def refresh(self, folder):
                if self.offline or folder['remote']=='archive':
                    raise ConnectTimeout()

        with tempfile.TemporaryDirectory() as temporary, patch('server.EwsTransport', Fixture), patch('server.ROOT', Path(temporary)):
            store=Store(':memory:')
            engine=Engine('boxa', {'protocol':'ews','deviceId':'synthetic'}, store)
            status=Path(temporary)/'boxa-status.json'
            with self.assertLogs(level='WARNING'):
                engine.refresh()
            self.assertFalse(json.loads(status.read_text())['ready'])
            engine.transport.offline=False
            with self.assertLogs(level='WARNING') as warnings:
                engine.refresh()
            self.assertIn('background-folder', warnings.output[-1])
            self.assertTrue(json.loads(status.read_text())['ready'])
            self.assertIsNone(engine.error)
