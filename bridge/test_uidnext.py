import sys,json,tempfile,threading,subprocess,unittest,weakref
from pathlib import Path
from types import SimpleNamespace

from server import Engine,ImapServer,Account,reactor,protocol,imap4,defer
from storage import Store

def fixture(root):
 store=Store(Path(root)/'state.sqlite3')
 for name in ['INBOX','Archive']:store.add_folder('fixture',name,name.lower())
 inbox=next(f for f in store.folders('fixture') if f['name']=='INBOX')
 headers=b'From: fixture@example.com\r\nTo: recipient@example.com\r\nSubject: synthetic\r\n\r\n'
 store.apply(inbox['id'],'one',[{'remote':name,'flags':[],'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':headers,'raw':headers+b'body\r\n'} for name in ['A','B']])
 class Transport:
  count=0
  def move(self,source,row,target):self.count+=1;return 'moved-'+str(self.count)
 engine=SimpleNamespace(key='fixture',store=store,config={'token':'synthetic-token'},ready=True,error=None,visible_ids={f['remote'] for f in store.folders('fixture')},lock=threading.RLock(),transport=Transport())
 engine.watchers=weakref.WeakSet()
 class AsyncAccount(Account):
  def create(self,name):
   if isinstance(name,bytes):name=name.decode('imap4-utf-7')
   pending=defer.Deferred()
   def finish():
    if name=='Failure':pending.errback(imap4.MailboxException('Synthetic create failure'));return
    store.add_folder('fixture',name,'created-'+name);engine.visible_ids.add('created-'+name);pending.callback(True)
   reactor.callLater(0.25,finish);return pending
 class FixtureServer(ImapServer):
  def do_IDLE(self,tag):
   def deliver():
    folder=self.mbox.folder()
    removed=self.mbox.rw
    change={'remote':'A','deleted':True} if removed else {
        'remote':'C','flags':[],'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':headers}
    store.apply(folder['id'],'two',[change])
    current=store.folder(folder['id'])
    Engine.announce(engine,folder['id'],store.counts(folder['id'])[0],folder['validity'],current['next_uid'],removed)
   super().do_IDLE(tag)
   reactor.callLater(0.05,deliver)
  select_IDLE=(do_IDLE,)
  def authenticateLogin(self,user,password):
   iface,account,logout=super().authenticateLogin(user,password);return iface,AsyncAccount(account.engine),logout
  def connectionMade(self):self.factory.active=getattr(self.factory,'active',0)+1;super().connectionMade()
  def connectionLost(self,reason):
   super().connectionLost(reason);self.factory.active-=1
   if not self.factory.active:reactor.callLater(0.05,reactor.stop)
 factory=protocol.Factory();factory.protocol=FixtureServer;factory.engines={'fixture':engine}
 reactor.addSystemEventTrigger('after','shutdown',store.db.close)
 listener=reactor.listenTCP(0,factory,interface='127.0.0.1');print(json.dumps({'port':listener.getHost().port}),flush=True)
 reactor.callLater(30,reactor.stop);reactor.run()

class WireFixTests(unittest.TestCase):
 def run_fixture(self,exercise):
  import imaplib
  with tempfile.TemporaryDirectory() as tmp:
   p=subprocess.Popen([sys.executable,__file__,'--fixture',tmp],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True);client=None
   try:
    line=p.stdout.readline()
    if not line:raise AssertionError('Fixture startup failed: '+p.stderr.read())
    client=imaplib.IMAP4('127.0.0.1',json.loads(line)['port'],timeout=8);client.login('fixture','synthetic-token');exercise(client)
   finally:
    if client:
     try:client.logout()
     except Exception:pass
    try:p.wait(timeout=5)
    except subprocess.TimeoutExpired:p.terminate();p.wait(timeout=5)
    p.stdout.close();p.stderr.close()
 def test_select_examine_uidnext_monotonic(self):
  def exercise(c):
   for readonly in [False,True]:
    self.assertEqual(c.select('INBOX',readonly=readonly)[0],'OK');self.assertEqual(c.response('UIDNEXT'),('UIDNEXT',[b'3']))
   self.assertEqual(c.select('Archive')[0],'OK');self.assertEqual(c.response('UIDNEXT'),('UIDNEXT',[b'1']))
   c.select('INBOX');self.assertEqual(c.uid('MOVE','1','Archive')[0],'OK');c.select('Archive');self.assertEqual(c.response('UIDNEXT'),('UIDNEXT',[b'2']))
   self.assertEqual(c.uid('MOVE','1','INBOX')[0],'OK');c.select('INBOX',readonly=True);self.assertEqual(c.response('UIDNEXT'),('UIDNEXT',[b'4']))
  self.run_fixture(exercise)
 def test_create_awaits_completion_and_reports_failure(self):
  def exercise(c):
   self.assertEqual(c.create('Delayed')[0],'OK');self.assertTrue(any(b'Delayed' in line for line in c.list()[1] if line))
   self.assertEqual(c.create('Failure')[0],'NO');self.assertFalse(any(b'Failure' in line for line in c.list()[1] if line))
  self.run_fixture(exercise)
 def test_idle_wakes_after_committed_new_mail(self):
  def exercise(c):
   self.assertIn('IDLE',c.capabilities)
   self.assertEqual(c.select('INBOX',readonly=True)[1],[b'2'])
   c.send(b'T1 IDLE\r\n')
   self.assertTrue(c.readline().startswith(b'+'))
   self.assertEqual(c.readline(),b'* 3 EXISTS\r\n')
   c.send(b'DONE\r\n')
   self.assertTrue(c.readline().startswith(b'T1 OK'))
   self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'1 2 3'])
  self.run_fixture(exercise)
 def test_idle_reselects_after_removal_without_lowering_exists(self):
  def exercise(c):
   self.assertEqual(c.select('INBOX')[1],[b'2'])
   c.send(b'T1 IDLE\r\n')
   self.assertTrue(c.readline().startswith(b'+'))
   self.assertEqual(c.readline(),b'')
  self.run_fixture(exercise)

if __name__=='__main__':
 if len(sys.argv)>1 and sys.argv[1]=='--fixture':fixture(sys.argv[2])
 else:
  evidence=Path(__file__).with_suffix('.log')
  with evidence.open('w',encoding='utf-8') as stream:outcome=unittest.TextTestRunner(stream=stream,verbosity=2).run(unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__]))
  print(json.dumps({'passed':outcome.wasSuccessful(),'tests':outcome.testsRun,'evidence':str(evidence)}));raise SystemExit(0 if outcome.wasSuccessful() else 1)
