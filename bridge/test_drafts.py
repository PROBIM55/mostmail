"""Local drafts identity must be discoverable without remote Drafts support."""
import tempfile,threading,unittest
from pathlib import Path
from unittest.mock import patch
from server import Account,Engine,FolderInfo,LOCAL_DRAFTS,imap4
from storage import Store

class NoServerDrafts:
    def __init__(self,*args):self.refreshed=[]
    def folders(self):return [('INBOX','inbox')]
    def refresh(self,folder):
        if folder['remote']==LOCAL_DRAFTS:raise AssertionError('Virtual drafts queried upstream')
        self.refreshed.append(folder['remote'])

class DraftTests(unittest.TestCase):
    def test_local_drafts_list_select_and_restart_without_server_drafts(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);store=Store(root/'cache.db')
            try:
                store.add_folder('boxa','Hidden legacy','hidden')
                hidden=next(f for f in store.folders('boxa') if f['remote']=='hidden')
                store.apply(hidden['id'],'old',[{'remote':'cached','flags':[],
                    'date':'Thu, 19 Nov 2026 12:00:00 +0000','headers':b'Subject: cached\r\n\r\n'}])
                with patch('server.EwsTransport',NoServerDrafts),patch('server.ROOT',root):
                    first=Engine('boxa',{'protocol':'ews','deviceId':'synthetic'},store)
                    account=Account(first)
                    self.assertEqual(first.visible_ids,{LOCAL_DRAFTS})
                    with self.assertRaises(imap4.MailboxException):account.listMailboxes('','*')
                    first.refresh()
                    self.assertIn(('Drafts',['\\Drafts']),[(n,f.getFlags()) for n,f in account.listMailboxes('','*')])
                    mailbox=account.select('Drafts')
                    self.assertEqual(mailbox.getMessageCount(),0)
                    identity=mailbox.folder_id
                    validity=mailbox.getUIDValidity()
                    first.refresh()
                    self.assertTrue(first.ready);self.assertIsNone(first.error)
                    self.assertEqual(first.transport.refreshed,['inbox','inbox'])
                    restarted=Engine('boxa',{'protocol':'ews','deviceId':'synthetic'},store)
                    self.assertEqual(Account(restarted).select('Drafts').folder_id,identity)
                    self.assertEqual(Account(restarted).select('Drafts').getUIDValidity(),validity)
                    self.assertIn(LOCAL_DRAFTS,restarted.visible_ids)
                    self.assertNotIn('hidden',restarted.visible_ids)
                    self.assertEqual(len(store.rows(hidden['id'])),1)
            finally:store.db.close()

if __name__=='__main__':unittest.main()
