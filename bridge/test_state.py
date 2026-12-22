import sys,tempfile,threading,hashlib,json,sqlite3,unittest
from pathlib import Path

from server import Engine,Mailbox,imap4
from storage import Store
from transports import EasTransport,ProtocolError

class FakeTransport:
 def __init__(self,fail=False):self.calls=[];self.fail=fail
 def send(self,raw,client_id):
  self.calls.append((raw,client_id))
  if self.fail:raise TimeoutError('synthetic lost response')

def engine(store,key='boxa',fail=False):
 e=Engine.__new__(Engine);e.key=key;e.config={'email':'owner@example.com','protocol':'eas' if key=='boxb' else 'ews'};e.store=store;e.lock=threading.RLock();e.transport=FakeTransport(fail);return e

def raw(op,variant='first'):
 return ('X-MostMail-Operation-ID: '+op+'\r\nMessage-ID: <'+variant+'@example.com>\r\nFrom: owner@example.com\r\nTo: recipient@example.com\r\nSubject: synthetic '+variant+'\r\n\r\nbody\r\n').encode()

class ReviewTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)/'state.sqlite3';self.store=Store(self.path)
 def tearDown(self):self.store.db.close();self.tmp.cleanup()
 def test_accepted_retry_after_restart_is_not_resubmitted(self):
  op='1'*32;e=engine(self.store)
  self.assertTrue(e.send(raw(op),['recipient@example.com']));self.assertTrue(e.send(raw(op,'rebuilt'),['recipient@example.com']));self.assertEqual(len(e.transport.calls),1)
  self.store.db.close();self.store=Store(self.path);restarted=engine(self.store)
  self.assertTrue(restarted.send(raw(op,'restart'),['recipient@example.com']));self.assertEqual(restarted.transport.calls,[])
 def test_unconfirmed_retry_is_fail_closed_and_durable(self):
  op='2'*32;e=engine(self.store,fail=True)
  self.assertFalse(e.send(raw(op),['recipient@example.com']));self.assertFalse(e.send(raw(op,'rebuilt'),['recipient@example.com']));self.assertEqual(len(e.transport.calls),1)
  self.store.db.close();self.store=Store(self.path);restarted=engine(self.store)
  self.assertFalse(restarted.send(raw(op),['recipient@example.com']));self.assertEqual(restarted.transport.calls,[])
 def test_operation_and_account_isolation(self):
  a=engine(self.store);b=engine(self.store,'boxb');op='3'*32
  self.assertTrue(a.send(raw(op),['recipient@example.com']));self.assertTrue(b.send(raw(op),['recipient@example.com']));self.assertTrue(a.send(raw('4'*32),['recipient@example.com']));self.assertEqual(len(a.transport.calls),2);self.assertEqual(len(b.transport.calls),1)
 def test_explicit_eas_recovery_reuses_id_and_is_consumed_once(self):
  op='5'*32;e=engine(self.store,'boxb',fail=True)
  self.assertFalse(e.send(raw(op),['recipient@example.com']))
  first_id=e.transport.calls[0][1]
  self.store.db.execute("UPDATE sends SET state='retry_authorized' WHERE account='boxb'");self.store.db.commit()
  e.transport.fail=False
  self.assertTrue(e.send(raw(op,'retry'),['recipient@example.com']))
  self.assertEqual(e.transport.calls[1][1],first_id)
  self.assertTrue(e.send(raw(op,'already-done'),['recipient@example.com']))
  self.assertEqual(len(e.transport.calls),2)
 def test_failed_explicit_recovery_is_not_repeated_and_ews_cannot_recover(self):
  op='6'*32;e=engine(self.store,'boxb',fail=True)
  self.assertFalse(e.send(raw(op),['recipient@example.com']))
  self.store.db.execute("UPDATE sends SET state='retry_authorized' WHERE account='boxb'");self.store.db.commit()
  self.assertFalse(e.send(raw(op),['recipient@example.com']))
  self.assertFalse(e.send(raw(op),['recipient@example.com']))
  self.assertEqual(len(e.transport.calls),2)
  other=engine(self.store,'boxa',fail=True)
  self.assertFalse(other.send(raw(op),['recipient@example.com']))
  self.store.db.execute("UPDATE sends SET state='retry_authorized' WHERE account='boxa'");self.store.db.commit()
  self.assertFalse(other.send(raw(op),['recipient@example.com']))
  self.assertEqual(len(other.transport.calls),1)
 def test_invalid_operation_cannot_submit(self):
  e=engine(self.store);self.assertFalse(e.send(raw('invalid'),['recipient@example.com']));self.assertEqual(e.transport.calls,[])
 def prepare_folder(self):
  self.store.add_folder('boxb','INBOX','folder');f=self.store.folders('boxb')[0]
  self.store.apply(f['id'],'old',[{'remote':'item','flags':[],'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':b'Subject: synthetic\r\n\r\n'}]);return self.store.folder(f['id'])
 def test_seen_and_synckey_commit_together(self):
  f=self.prepare_folder();t=EasTransport.__new__(EasTransport);t.store=self.store;t.client=type('FakeClient',(),{'sync':lambda *a:('new',[],False)})()
  t.set_flags(f,self.store.rows(f['id'])[0],['\\Seen'])
  self.assertEqual(self.store.folder(f['id'])['sync_key'],'new');self.assertEqual(json.loads(self.store.rows(f['id'])[0]['flags']),['\\Seen'])
 def test_seen_and_synckey_rollback_together(self):
  f=self.prepare_folder();t=EasTransport.__new__(EasTransport);t.store=self.store;t.client=type('FakeClient',(),{'sync':lambda *a:('new',[],False)})()
  self.store.db.execute("CREATE TEMP TRIGGER deny_key BEFORE UPDATE OF sync_key ON folders BEGIN SELECT RAISE(ABORT,'injected'); END;")
  with self.assertRaises(sqlite3.IntegrityError):t.set_flags(f,self.store.rows(f['id'])[0],['\\Seen'])
  self.assertEqual(self.store.folder(f['id'])['sync_key'],'old');self.assertEqual(json.loads(self.store.rows(f['id'])[0]['flags']),[])
 def test_reset_changes_generation_and_clears_mapping(self):
  f=self.prepare_folder();self.store.reset_folder(f['id']);after=self.store.folder(f['id'])
  self.assertEqual(after['sync_key'],'0');self.assertEqual(after['next_uid'],1);self.assertNotEqual(after['validity'],f['validity']);self.assertEqual(self.store.rows(f['id']),[])

 def test_selected_old_generation_is_rejected(self):
  f=self.prepare_folder();e=type('FakeEngine',(),{'store':self.store})();selected=Mailbox(e,f)
  self.store.reset_folder(f['id'])
  with self.assertRaises(imap4.MailboxException):selected.rows()
  new=Mailbox(e,self.store.folder(f['id']));self.assertEqual(new.rows(),[])
 def test_invalid_synckey_resets_then_recovers(self):
  f=self.prepare_folder()
  class FakeSync:
   def __init__(self):self.calls=[]
   def sync(self,remote,key='0',commands=None,*,window_size=50):
    self.calls.append(key)
    if key=='old':raise ProtocolError('Sync: status 3')
    return ('initial' if key=='0' else 'next',[],False)
  t=EasTransport.__new__(EasTransport);t.store=self.store;t.client=FakeSync()
  with self.assertRaises(ProtocolError):t.refresh(f)
  reset=self.store.folder(f['id']);self.assertEqual(reset['sync_key'],'0');self.assertNotEqual(reset['validity'],f['validity'])
  t.refresh(reset);self.assertEqual(self.store.folder(f['id'])['sync_key'],'next');self.assertEqual(t.client.calls,['old','0','initial'])
 def test_readonly_mailbox_cannot_store(self):
  f=self.prepare_folder();e=type('FakeEngine',(),{'store':self.store})();selected=Mailbox(e,f,rw=False)
  with self.assertRaises(imap4.ReadOnlyMailbox):selected.store([],['\\Seen'],1,True)

if __name__=='__main__':
 evidence=Path(__file__).with_suffix('.log')
 with evidence.open('w',encoding='utf-8') as stream:
  outcome=unittest.TextTestRunner(stream=stream,verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(ReviewTests))
 print(json.dumps({'passed':outcome.wasSuccessful(),'tests':outcome.testsRun,'evidence':str(evidence)}))
 raise SystemExit(0 if outcome.wasSuccessful() else 1)
