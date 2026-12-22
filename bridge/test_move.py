import sys,io,json,tempfile,threading,subprocess,unittest,datetime as dt
from pathlib import Path
from types import SimpleNamespace

from server import ImapServer,reactor,protocol
from storage import Store
from transports import EwsTransport,EasTransport
from eas import ActiveSync
from wbxml import n

def item(remote='A',seen=False,subject=None):
 raw=('From: sender@example.com\r\nTo: recipient@example.com\r\nSubject: '+(subject or remote)+'\r\nMessage-ID: <'+remote+'@example.com>\r\n\r\nsynthetic body\r\n').encode()
 return {'remote':remote,'flags':['\\Seen'] if seen else [],'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':raw[:raw.index(b'\r\n\r\n')+4],'raw':raw}

def fixture(root):
 store=Store(Path(root)/'state.sqlite3');engines={}
 for key in ['fixture','other']:
  for name,remote in [('INBOX','inbox'),('Archive','archive'),('Папки/Тест','ru')]:store.add_folder(key,name,key+'-'+remote)
  inbox=next(f for f in store.folders(key) if f['name']=='INBOX')
  store.apply(inbox['id'],'key',[item(key+'-A'),item(key+'-B')])
  class FakeMove:
   count=0
   def move(self,source,row,target):
    self.count+=1;return 'moved-'+str(self.count)
  engines[key]=SimpleNamespace(key=key,store=store,config={'token':key+'-token'},ready=True,error=None,
   visible_ids={f['remote'] for f in store.folders(key)},lock=threading.RLock(),transport=FakeMove())
 class FixtureServer(ImapServer):
  def connectionMade(self):
   self.factory.active=getattr(self.factory,'active',0)+1;super().connectionMade()
  def connectionLost(self,reason):
   super().connectionLost(reason);self.factory.active-=1
   if not self.factory.active:reactor.callLater(0.05,reactor.stop)
 factory=protocol.Factory();factory.protocol=FixtureServer;factory.engines=engines
 reactor.addSystemEventTrigger('after','shutdown',store.db.close)
 listener=reactor.listenTCP(0,factory,interface='127.0.0.1');print(json.dumps({'port':listener.getHost().port}),flush=True)
 reactor.callLater(80,reactor.stop);reactor.run()

class WireMoveTests(unittest.TestCase):
 def test_uid_move_wire_preserves_identity_and_guards(self):
  import imaplib
  with tempfile.TemporaryDirectory() as tmp:
   p=subprocess.Popen([sys.executable,__file__,'--fixture',tmp],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
   clients=[]
   try:
    line=p.stdout.readline()
    if not line:raise AssertionError('Fixture startup failed: '+p.stderr.read())
    port=json.loads(line)['port'];c=imaplib.IMAP4('127.0.0.1',port,timeout=12);clients.append(c)
    c.login('fixture','fixture-token');self.assertIn('MOVE',c.capabilities);self.assertNotIn('UIDPLUS',c.capabilities)
    c.select('INBOX',readonly=True);self.assertEqual(c.uid('MOVE','1','Archive')[0],'NO');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'1 2'])
    c.select('INBOX');self.assertEqual(c.uid('MOVE','1:2','Archive')[0],'NO');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'1 2'])
    self.assertEqual(c.uid('MOVE','1','Archive')[0],'OK');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'2'])
    c.select('Archive');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'1'])
    self.assertEqual(c.uid('MOVE','1','INBOX')[0],'OK');c.select('INBOX');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'2 3'])
    self.assertEqual(c.uid('MOVE','3','INBOX')[0],'OK');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'2 3'])
    self.assertEqual(c.uid('MOVE','999','Archive')[0],'OK');self.assertEqual(c.uid('SEARCH',None,'ALL')[1],[b'2 3'])
    ru='Папки/Тест'.encode('imap4-utf-7').decode('ascii');self.assertEqual(c.uid('MOVE','3','"'+ru+'"')[0],'OK')
    c.select('"'+ru+'"');status,parts=c.uid('FETCH','1','(UID BODY.PEEK[])');self.assertEqual(status,'OK');self.assertTrue(any(b'<fixture-A@example.com>' in x[1] for x in parts if isinstance(x,tuple)))
    other=imaplib.IMAP4('127.0.0.1',port,timeout=12);clients.append(other);other.login('other','other-token');other.select('INBOX',readonly=True);self.assertEqual(other.uid('SEARCH',None,'ALL')[1],[b'1 2'])
   finally:
    for c in clients:
     try:c.logout()
     except Exception:pass
    try:p.wait(timeout=10)
    except subprocess.TimeoutExpired:p.terminate();p.wait(timeout=10)
    p.stdout.close();p.stderr.close()

class StateMoveTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.store=Store(Path(self.tmp.name)/'state.sqlite3');self.store.add_folder('fixture','INBOX','source');self.store.add_folder('fixture','Archive','target');self.source=next(f for f in self.store.folders('fixture') if f['name']=='INBOX');self.target=next(f for f in self.store.folders('fixture') if f['name']=='Archive');self.store.apply(self.source['id'],'old',[item()])
 def tearDown(self):self.store.db.close();self.tmp.cleanup()
 def test_move_allocates_target_uid_and_retires_source(self):
  row=self.store.rows(self.source['id'])[0];self.store.moved(self.source,row,self.target,'new-id')
  self.assertEqual(self.store.rows(self.source['id']),[]);self.assertEqual(self.store.rows(self.target['id'])[0]['uid'],1);self.assertEqual(self.store.folder(self.target['id'])['next_uid'],2)
 def test_move_to_preexisting_tombstone_resurrects_it(self):
  self.store.apply(self.target['id'],'target-key',[item('reused')]);original=self.store.rows(self.target['id'])[0]['uid'];self.store.apply(self.target['id'],'target-key2',[{'remote':'reused','deleted':True}]);row=self.store.rows(self.source['id'])[0]
  self.store.moved(self.source,row,self.target,'reused');rows=self.store.rows(self.target['id']);self.assertEqual(len(rows),1);self.assertGreater(rows[0]['uid'],original)
 def test_remote_folder_rename_preserves_one_row(self):
  self.store.add_folder('fixture','Renamed Archive','target');matches=[f for f in self.store.folders('fixture') if f['remote']=='target'];self.assertEqual(len(matches),1);self.assertEqual(matches[0]['id'],self.target['id']);self.assertEqual(matches[0]['name'],'Renamed Archive')
 def fake_transport(self,events,initial=False):
  class FakeFolder:
   def sync_items(folder,**kwargs):
    yield from events
    folder.item_sync_state='finished'
  t=EwsTransport.__new__(EwsTransport);t.store=self.store;t.by_id={'source':FakeFolder()};f=self.store.folder(self.source['id'])
  if initial:f=dict(f,sync_key='0')
  return t,f
 def fake_message(self,remote,subject,read=False):
  return SimpleNamespace(id=remote,sender=None,subject=subject,to_recipients=[],cc_recipients=[],datetime_received=dt.datetime(2026,11,19,12,tzinfo=dt.timezone.utc),is_read=read,message_id='<'+remote+'@example.com>',has_attachments=False)
 def test_ews_create_then_read_change_keeps_last_state(self):
  t,f=self.fake_transport([('create',self.fake_message('new','New',False)),('read_flag_change',(SimpleNamespace(id='new'),True))],initial=True);t.refresh(f)
  rows=self.store.rows(self.source['id']);row=next(r for r in rows if r['remote']=='new');self.assertEqual(json.loads(row['flags']),['\\Seen']);self.assertEqual(self.store.folder(self.source['id'])['sync_key'],'finished')
 def test_ews_update_then_read_change_keeps_new_headers(self):
  t,f=self.fake_transport([('update',self.fake_message('A','Changed',False)),('read_flag_change',(SimpleNamespace(id='A'),True))]);t.refresh(f)
  row=self.store.rows(self.source['id'])[0];self.assertIn(b'Changed',row['headers']);self.assertEqual(json.loads(row['flags']),['\\Seen'])

class HierarchyTests(unittest.TestCase):
 def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.store=Store(Path(self.tmp.name)/'state.sqlite3')
 def tearDown(self):self.store.db.close();self.tmp.cleanup()
 def client(self,responses,key='0',cache=None):
  c=ActiveSync.__new__(ActiveSync);c.hierarchy_key=key;c.folder_cache=cache or {};c.calls=[]
  def command(cmd,tree):c.calls.append((cmd,tree.text(7,0x12)));return responses.pop(0)
  c.command=command;return c
 def transport(self,c):t=EasTransport.__new__(EasTransport);t.store=self.store;t.meta_key='boxb.hierarchy';t.client=c;return t
 def add(self,identity,name,type=12):return n(7,15,n(7,8,text=identity),n(7,9,text='0'),n(7,7,text=name),n(7,10,text=str(type)))
 def response(self,key,*changes):return n(7,22,n(7,12,text='1'),n(7,18,text=key),n(7,14,*changes))
 def test_hierarchy_incremental_updates_deletes_and_restart(self):
  c=self.client([self.response('k1',self.add('A','INBOX',2),self.add('B','Old')),self.response('k2',n(7,17,n(7,8,text='B'),n(7,7,text='New')),n(7,16,n(7,8,text='A')))])
  t=self.transport(c);t.folders();t.folders();saved=self.store.get_meta('boxb.hierarchy')
  self.assertEqual(c.calls,[('FolderSync','0'),('FolderSync','k1')]);self.assertEqual(set(saved['folders']),{'B'});self.assertEqual(saved['folders']['B']['name'],'New');self.assertEqual(saved['folders']['B']['type'],12)
  after=self.client([self.response('k3')],saved['key'],saved['folders']);self.transport(after).folders();self.assertEqual(after.calls,[('FolderSync','k2')]);self.assertEqual(self.store.get_meta('boxb.hierarchy')['key'],'k3')
 def test_invalid_hierarchy_key_restarts_once_with_clean_tree(self):
  c=self.client([n(7,22,n(7,12,text='9')),self.response('fresh',self.add('N','New'))],'invalid',{'old':{'id':'old','parent':'0','name':'Old','type':12}})
  self.transport(c).folders();self.assertEqual(c.calls,[('FolderSync','invalid'),('FolderSync','0')]);saved=self.store.get_meta('boxb.hierarchy');self.assertEqual(saved['key'],'fresh');self.assertEqual(set(saved['folders']),{'N'})
 def test_create_folder_persists_new_hierarchy_before_success(self):
  c=self.client([n(7,19,n(7,12,text='1'),n(7,18,text='created'),n(7,8,text='new-folder'))],'old',{})
  self.store.set_meta('boxb.hierarchy',{'key':'old','folders':{}});self.transport(c).create_folder('Archive');saved=self.store.get_meta('boxb.hierarchy');self.assertEqual(saved['key'],'created');self.assertIn('new-folder',saved['folders'])
 def test_apply_reappearance_uses_fresh_uid(self):
  self.store.add_folder('fixture','INBOX','A');f=self.store.folders('fixture')[0];self.store.apply(f['id'],'one',[item()]);uid=self.store.rows(f['id'])[0]['uid'];self.store.apply(f['id'],'two',[{'remote':'A','deleted':True}]);self.store.apply(f['id'],'three',[item()]);self.assertGreater(self.store.rows(f['id'])[0]['uid'],uid)
 def test_authoritative_refresh_preserves_live_uids(self):
  self.store.add_folder('fixture','INBOX','A');f=self.store.folders('fixture')[0];self.store.apply(f['id'],'one',[item()]);uid=self.store.rows(f['id'])[0]['uid'];self.store.apply(f['id'],'two',[item()],authoritative=True);self.assertEqual(self.store.rows(f['id'])[0]['uid'],uid)

if __name__=='__main__':
 if len(sys.argv)>1 and sys.argv[1]=='--fixture':fixture(sys.argv[2])
 else:
  evidence=Path(__file__).with_suffix('.log')
  with evidence.open('w',encoding='utf-8') as stream:outcome=unittest.TextTestRunner(stream=stream,verbosity=2).run(unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__]))
  print(json.dumps({'passed':outcome.wasSuccessful(),'tests':outcome.testsRun,'evidence':str(evidence)}));raise SystemExit(0 if outcome.wasSuccessful() else 1)
