"""Exchange transports; mailbox mutation is only performed for client commands."""
import datetime as dt
import email.policy
import email.utils
import json
import hashlib
import time
from email.message import Message
from eas import ActiveSync, ProtocolError, n
from exchangelib import Account, Configuration, Credentials, DELEGATE, NTLM
from exchangelib.protocol import BaseProtocol


from profiles import credential


def headers(subject, sender, to, cc, date, message_id, attachments=False):
    # compat32 does not parse address grammar on assignment. Exchange may
    # contain legacy malformed address headers that make headerregistry very
    # expensive; only already-encoded metadata is synthesized here.
    msg = Message(policy=email.policy.compat32)
    for key,value in [('Subject',subject),('From',sender),('To',to),('Cc',cc),
                      ('Date',date),('Message-ID',message_id),
                      ('X-Most-Has-Attachments','yes' if attachments else 'no')]:
        if value:
            msg[key] = str(value)[:32768].replace('\r',' ').replace('\n',' ')
    msg.set_payload('')
    return msg.as_bytes(policy=email.policy.compat32.clone(linesep='\r\n'))


def rfcdate(value):
    if not value:
        return email.utils.format_datetime(dt.datetime.now(dt.timezone.utc))
    if isinstance(value,str):
        value=dt.datetime.fromisoformat(value.replace('Z','+00:00'))
    return email.utils.format_datetime(value)


class EasTransport:
    def __init__(self, key, device_id, store):
        c=credential(key)
        self.store=store
        self.client=ActiveSync(c['endpoint'],
                              c['username'],c['password'],device_id)
        self.reader_credentials=(self.client.endpoint,c['username'],c['password'],device_id)
        self.meta_key=key+'.hierarchy'
        hierarchy=store.get_meta(self.meta_key)
        if hierarchy:
            self.client.hierarchy_key=hierarchy['key'];self.client.folder_cache=hierarchy['folders']

    def folders(self):
        result=[]
        used=set()
        roles={2:'INBOX',5:'Sent',4:'Trash'}
        folders=self.client.folders()
        self.store.set_meta(self.meta_key,{'key':self.client.hierarchy_key,'folders':self.client.folder_cache})
        for folder in folders:
            # 14.1 cannot sync Drafts. Calendar/tasks/contacts are not email.
            if folder['type'] in (2,4,5,12):
                custom={'archive':'Archive','archives':'Archive','архив':'Archive','spam':'Spam','junk':'Spam'}
                name=roles.get(folder['type'],custom.get(folder['name'].casefold(),'Папки/'+folder['name']))
                if name in used: name='Folders/'+folder['id']
                used.add(name);result.append((name,folder['id']))
        return result

    def refresh(self, folder):
        key=folder['sync_key']
        if key=='0':
            key,_,_=self.client.sync(folder['remote'])
            self.store.apply(folder['id'],key,[])
        page_until=time.monotonic()+8
        for _ in range(2):
            try:
                new_key,changes,more=self.client.sync(folder['remote'],key,window_size=5)
            except ProtocolError as error:
                if str(error)=='Sync: status 3':
                    self.store.reset_folder(folder['id'])
                raise
            items=[]
            previous={x['remote']:x for x in self.store.rows(folder['id'],include_raw=False)}
            for change in changes:
                remote=change.text(0,0x0d)
                if change.tag in (9,0x21):
                    items.append({'remote':remote,'deleted':True})
                    continue
                app=change.child(0,0x1d)
                if app is None:
                    continue
                old=previous.get(remote)
                flags=json.loads(old['flags']) if old else []
                if app.child(2,0x15) is not None:
                    flags=[x for x in flags if x!='\\Seen']
                    if app.text(2,0x15)=='1': flags.append('\\Seen')
                date=old['date'] if old else rfcdate(None)
                if app.child(2,0x0f):
                    try: date=rfcdate(app.text(2,0x0f))
                    except (ValueError, OverflowError): pass
                header=old['headers'] if old else None
                if header is None:
                    # Read only through the header terminator for the real
                    # Message-ID/References. No eager MIME or attachment fetch.
                    header=self.client.fetch(folder['remote'],remote,headers_only=True)
                    parts=app.child(17,14)
                    if parts and any(a.text(17,21)!='1' for a in parts.all(17,15)):
                        header=b'X-Most-Has-Attachments: yes\r\n'+header
                items.append({'remote':remote,'flags':flags,'date':date,'headers':header})
            self.store.apply(folder['id'],new_key,items)
            key=new_key
            if not more or time.monotonic()>=page_until: break

    def content(self, folder, row):
        reader=ActiveSync(*self.reader_credentials)
        with reader.http:
            body,html,items=reader.body(folder['remote'],row['remote'])
        files=[(item.text(17,16),None,int(item.text(17,12,'0')),item.text(17,19),
                item.text(17,21)=='1',item.text(17,17)) for item in items]
        return body,html,files,None

    def attachment(self, reference):
        reader=ActiveSync(*self.reader_credentials)
        with reader.http:
            return reader.attachment(reference)

    def raw(self, folder, row):
        # Each concurrent read owns its HTTP connection. The polling and
        # mutation session remains independent from slow attachment transfers.
        reader=ActiveSync(*self.reader_credentials)
        with reader.http:
            return reader.fetch(folder['remote'],row['remote'])

    def set_flags(self, folder, row, flags):
        allowed={'\\Seen','\\Deleted'}
        if (set(flags)^set(json.loads(row['flags'])))-allowed:
            raise ProtocolError('This ActiveSync flag is not supported yet')
        if ('\\Seen' in flags) != ('\\Seen' in json.loads(row['flags'])):
            key,changes,_=self.client.sync(folder['remote'],folder['sync_key'],[
                n(0,8,n(0,0x0d,text=row['remote']),n(0,0x1d,n(2,0x15,text='1' if '\\Seen' in flags else '0')))])
            # Do not discard simultaneous server changes: a dedicated mutation
            # uses GetChanges=0; refresh processes later changes normally.
            if changes:
                raise ProtocolError('Unexpected changes during flag mutation')
            self.store.apply(folder['id'],key,[{'remote':row['remote'],'flags':flags,
                'date':row['date'],'headers':row['headers']}])

    def send(self, raw, client_id):
        self.client.send(raw,client_id)

    def create_folder(self,name):
        identity=self.client.create_folder(name)
        self.store.set_meta(self.meta_key,{'key':self.client.hierarchy_key,'folders':self.client.folder_cache})
        return identity

    def move(self,folder,row,target):
        return self.client.move(row['remote'],folder['remote'],target['remote'])


class EwsTransport:
    def __init__(self, key, device_id, store):
        c=credential(key)
        BaseProtocol.TIMEOUT=30
        config=Configuration(service_endpoint=c['endpoint'],
            credentials=Credentials(c['username'],c['password']),auth_type=NTLM,max_connections=3)
        self.account=Account(c['email'],config=config,autodiscover=False,access_type=DELEGATE)
        self.store=store
        self.by_id={}

    def folders(self):
        seen=set();used=set()
        for name,attr in [('INBOX','inbox'),('Sent','sent'),('Trash','trash'),('Spam','junk')]:
            folder=getattr(self.account,attr)
            self.by_id[folder.id]=folder
            seen.add(folder.id);used.add(name)
            yield name,folder.id
        import time
        if time.monotonic()-getattr(self,'hierarchy_time',0)>300:
            self.account.root.clear_cache()
            self.hierarchy_time=time.monotonic()
        for folder in self.account.msg_folder_root.walk():
            if folder.id in seen or folder.folder_class!='IPF.Note' or folder.DISTINGUISHED_FOLDER_ID: continue
            self.by_id[folder.id]=folder
            known={'archive':'Archive','archives':'Archive','архив':'Archive'}
            name=known.get((folder.name or '').casefold(),'Папки'+folder.absolute)
            if name in used: name='Folders/'+hashlib.sha256(folder.id.encode()).hexdigest()[:8]
            used.add(name)
            yield name,folder.id

    def refresh(self, folder):
        source=self.by_id[folder['remote']]
        fields=['subject','sender','to_recipients','cc_recipients','datetime_received',
                'is_read','message_id','has_attachments']
        changes=[]
        initial=folder['sync_key'] in ('0','ews')
        source.item_sync_state=None
        previous={row['remote']:row for row in self.store.rows(folder['id'],include_raw=False)}
        try:
            updates=list(source.sync_items(sync_state=None if initial else folder['sync_key'],
                only_fields=fields,max_changes_returned=256))
        except Exception as error:
            if type(error).__name__=='ErrorInvalidSyncStateData':
                self.store.reset_folder(folder['id'])
            raise
        for kind,item in updates:
            if kind=='delete':
                changes.append({'remote':item.id,'deleted':True})
                previous.pop(item.id,None)
                continue
            if kind=='read_flag_change':
                identity,is_read=item
                old=previous.get(identity.id)
                if old:
                    flags=[f for f in json.loads(old['flags']) if f!='\\Seen']
                    if is_read: flags.append('\\Seen')
                    changes.append({'remote':identity.id,'flags':flags,'headers':old['headers'],'date':old['date']})
                    previous[identity.id]=dict(old,flags=json.dumps(flags))
                continue
            def addresses(values):
                from email.header import Header
                result=[]
                for x in values or []:
                    address=x.email_address or ''
                    try: result.append(email.utils.formataddr((x.name or '',address)))
                    except UnicodeEncodeError:
                        result.append(Header(x.name or address,'utf-8').encode())
                return ', '.join(result)
            sender=addresses([item.sender]) if item.sender else ''
            date=rfcdate(item.datetime_received)
            record={'remote':item.id,'date':date,'flags':['\\Seen'] if item.is_read else [],
                'headers':headers(item.subject or '',sender,addresses(item.to_recipients),
                    addresses(item.cc_recipients),date,item.message_id,item.has_attachments)}
            changes.append(record)
            previous[item.id]=dict(record,flags=json.dumps(record['flags']))
        self.store.apply(folder['id'],source.item_sync_state,changes,authoritative=initial)

    def content(self, folder, row):
        from exchangelib import HTMLBody
        from exchangelib.attachments import ItemAttachment
        # FileAttachment.content is lazy. Do not touch it on GetItem.
        item=self.by_id[folder['remote']].all().only('body','attachments','in_reply_to').get(id=row['remote'])
        files=[]
        for part in item.attachments or []:
            name=part.name or ''
            mime=part.content_type
            if isinstance(part,ItemAttachment):
                if not name.lower().endswith('.eml'):
                    name=(name or 'message')+'.eml'
                mime='message/rfc822'
            files.append((name,mime,part.size or 0,part.content_id,part.is_inline,part))
        return str(item.body or ''),isinstance(item.body,HTMLBody),files,item.in_reply_to

    def attachment(self, part):
        from exchangelib.attachments import ItemAttachment
        data=part.item.mime_content if isinstance(part,ItemAttachment) else part.content
        if data is None:
            raise ProtocolError('Exchange did not return the file')
        return bytes(data)

    def raw(self, folder, row):
        return bytes(self.by_id[folder['remote']].all().only('mime_content').get(id=row['remote']).mime_content)

    def set_flags(self, folder, row, flags):
        allowed={'\\Seen','\\Deleted'}
        if (set(flags)^set(json.loads(row['flags'])))-allowed:
            raise ProtocolError('This Exchange flag is not supported yet')
        old=json.loads(row['flags'])
        if ('\\Seen' in flags)!=('\\Seen' in old):
            item=self.by_id[folder['remote']].all().only('is_read').get(id=row['remote'])
            item.is_read='\\Seen' in flags
            item.save(update_fields=['is_read'])

    def send(self, raw, client_id):
        from exchangelib import Message
        # EWS MIME preserves Bcc added by SMTP envelope handling.
        msg=Message(account=self.account,mime_content=raw)
        # High-level API checks service error results before acknowledging SMTP.
        msg.send(save_copy=True,copy_to_folder=self.account.sent)

    def create_folder(self,name):
        from exchangelib.folders import Folder
        folder=Folder(parent=self.account.msg_folder_root,name=name,folder_class='IPF.Note')
        folder.save();self.by_id[folder.id]=folder
        self.account.root.clear_cache()
        return folder.id

    def move(self,folder,row,target):
        item=self.by_id[folder['remote']].all().only('subject').get(id=row['remote'])
        item.move(to_folder=self.by_id[target['remote']])
        if not item.id: raise ProtocolError('EWS move returned no destination identity')
        return item.id
