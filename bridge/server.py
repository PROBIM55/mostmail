"""Loopback-only TLS IMAP/SMTP bridge, served by Twisted.

Mail remains on Exchange. This cache uses stable UIDs and atomic sync state.
No credentials, message contents or SMTP arguments are logged.
"""
import base64
import datetime as dt
import email.policy
import email.utils
import hashlib
import hmac
import io
import json
import logging
import os
import threading
import time
import traceback
import uuid
import weakref
from email.parser import BytesParser
from pathlib import Path
import win32crypt
from zope.interface import implementer
from twisted.internet import reactor, ssl, task, threads, defer, protocol
from twisted.python.threadpool import ThreadPool
from twisted.python.failure import Failure
from twisted.protocols.basic import LineReceiver
from twisted.mail import imap4
from twisted.cred.error import UnauthorizedLogin
from storage import Store
from transports import EasTransport, EwsTransport
from address_books import AddressBookSite, AddressBook
from mail_content import MailApi

from profiles import ROOT
LOCAL_DRAFTS='mostmail:local-drafts'
BODY_REPLY_TIMEOUT=12


def unprotect(path):
    return win32crypt.CryptUnprotectData(path.read_bytes(),None,None,None,0)[1]


@implementer(imap4.IMessage, imap4.IMessagePart, imap4.IMessageFile)
class Message:
    def __init__(self, raw, row, part=None):
        self.raw=raw
        self.row=row
        self.subpart=part is not None
        self.cached_size=None
        self._part=part

    @property
    def part(self):
        if self._part is None:
            self._part=BytesParser(policy=email.policy.compat32).parsebytes(self.raw)
        return self._part

    def getHeaders(self, negate, *names):
        names={x.decode('ascii').lower() if isinstance(x,bytes) else x.lower() for x in names}
        from email.header import Header
        result={}
        for key,value in self.part.items():
            if (key.lower() in names)==bool(negate):continue
            value=str(value)
            result[key.lower()]=value if value.isascii() else Header(value,'utf-8').encode()
        return result

    def getBodyFile(self):
        raw=self.raw
        split=raw.find(b'\r\n\r\n')
        return io.BytesIO(raw[split+4:] if split>=0 else b'')

    def getSize(self):
        if self.cached_size is not None: return self.cached_size
        return len(self.getBodyFile().getvalue()) if self.subpart else len(self.raw)
    def open(self): return io.BytesIO(self.raw)
    def isMultipart(self): return self.part.is_multipart()
    def getSubPart(self, index):
        parts=self.part.get_payload()
        if not isinstance(parts,list): raise IndexError(index)
        part=parts[index]
        return Message(part.as_bytes(policy=email.policy.compat32.clone(linesep='\r\n')),self.row,part)
    def getUID(self): return self.row['uid']
    def getFlags(self): return json.loads(self.row['flags'])
    def getInternalDate(self): return self.row['date']


class ContentReads:
    """Bound expensive Exchange reads independently of header synchronization."""
    def __init__(self):
        self.lock=threading.Lock()
        self.active={}
        self.failures={}

    def load(self, key, fetch):
        now=time.monotonic()
        with self.lock:
            self.failures={k:until for k,until in self.failures.items() if until>now}
            if key in self.active:
                raise imap4.MailboxException('Message content download is already running')
            if key in self.failures or len(self.active)>=2:
                raise imap4.MailboxException('Message content is temporarily unavailable')
            self.active[key]=now
        try:
            return fetch()
        except Exception:
            with self.lock:
                if len(self.failures)>=32:
                    del self.failures[next(iter(self.failures))]
                self.failures[key]=time.monotonic()+60
            raise
        finally:
            with self.lock:
                self.active.pop(key,None)

    def delayed(self):
        now=time.monotonic()
        with self.lock:
            return (any(now-start>=BODY_REPLY_TIMEOUT for start in self.active.values()) or
                    any(until>now for until in self.failures.values()))


@implementer(imap4.IMailbox,imap4.IMailboxInfo)
class Mailbox:
    def __init__(self, engine, folder, rw=True):
        self.engine=engine
        self.folder_id=folder['id']
        self.validity=folder['validity']
        self.full_fetch=False
        self.size_fetch=False
        self.listeners=[]
        self.rw=rw

    def folder(self):
        folder=self.engine.store.folder(self.folder_id)
        if folder['validity']!=self.validity:
            raise imap4.MailboxException('Mailbox generation changed; reconnect and SELECT again')
        return folder
    def rows(self, *, include_raw=True):
        self.folder()
        return self.engine.store.rows(self.folder_id,include_raw=include_raw)
    def getFlags(self): return ['\\Seen','\\Deleted']
    def getHierarchicalDelimiter(self): return '/'
    def getUIDValidity(self): return self.folder()['validity']
    def getUIDNext(self): return self.folder()['next_uid']
    def getUID(self, seq): return self.rows(include_raw=False)[seq-1]['uid']
    def getMessageCount(self): return self.engine.store.counts(self.folder_id)[0]
    def getRecentCount(self): return 0
    def getUnseenCount(self): return self.engine.store.counts(self.folder_id)[1]
    def isWriteable(self): return self.rw
    def addListener(self, listener):
        self.listeners.append(listener)
        watchers=getattr(self.engine,'watchers',None)
        if watchers is not None: watchers.add(self)
    def removeListener(self, listener):
        if listener in self.listeners: self.listeners.remove(listener)
    def close(self): pass
    def destroy(self): raise imap4.MailboxException('Folder deletion is not supported')
    def requestStatus(self, names):
        values={'MESSAGES':self.getMessageCount(),'RECENT':0,'UNSEEN':self.getUnseenCount(),
                'UIDVALIDITY':self.getUIDValidity(),'UIDNEXT':self.getUIDNext()}
        return {n:values[n] for n in names if n in values}
    def addMessage(self, *args):
        raise imap4.MailboxException('APPEND is not supported by this Exchange adapter')
    def expunge(self):
        raise imap4.MailboxException('Expunge is not enabled for this Exchange adapter')

    def fetch(self, messages, uid):
        full=self.full_fetch
        size=self.size_fetch and not full
        def load():
            result=[]
            rows=self.rows(include_raw=False)
            maximum=max((r['uid'] for r in rows),default=0) if uid else len(rows)
            messages.last=maximum
            for seq,row in enumerate(rows,1):
                if (row['uid'] if uid else seq) not in messages: continue
                raw=self.engine.store.raw(self.folder_id,row['remote']) if full else row['headers']
                if full and raw is None:
                    def download():
                        current=self.engine.store.raw(self.folder_id,row['remote'])
                        if current is not None:
                            return current
                        raw=self.engine.transport.raw(self.folder(),row)
                        self.folder()
                        self.engine.store.cache_raw(self.folder_id,row['remote'],raw,validity=self.validity)
                        return raw
                    key=(self.folder_id,self.validity,row['remote'])
                    raw=self.engine.content_reads.load(key,download)
                message=Message(raw,row)
                if size:
                    with self.engine.store.lock:
                        record=self.engine.store.db.execute(
                            'SELECT length(raw) FROM messages WHERE folder=? AND remote=? AND uid=? AND present=1',
                            (self.folder_id,row['remote'],row['uid'])).fetchone()
                    message.cached_size=record[0] if record and record[0] is not None else -1
                result.append((seq,message))
            return result
        result=threads.deferToThread(load)
        if full:
            # A timed-out IMAP request releases the client. The running worker
            # still fills the verified cache, so a repeat can use its result.
            result.addTimeout(BODY_REPLY_TIMEOUT,reactor)
        return result

    def store(self, messages, flags, mode, uid):
        if not self.rw: raise imap4.ReadOnlyMailbox()
        def update():
            result={}
            with self.engine.lock:
                rows=self.rows(include_raw=False)
                messages.last=max((r['uid'] for r in rows),default=0) if uid else len(rows)
                for seq,row in enumerate(rows,1):
                    if (row['uid'] if uid else seq) not in messages: continue
                    old=set(json.loads(row['flags']))
                    new=old-set(flags) if mode==-1 else (old|set(flags) if mode==1 else set(flags))
                    # Deletion isn't enabled until MOVE/expunge is implemented.
                    if '\\Deleted' in new:
                        raise imap4.MailboxException('Use the web mailbox for deletion until MOVE is enabled')
                    self.engine.transport.set_flags(self.folder(),row,list(new))
                    self.engine.store.flags(self.folder_id,row['remote'],list(new))
                    result[seq]=sorted(new)
            return result
        return threads.deferToThread(update)


@implementer(imap4.IAccount,imap4.INamespacePresenter)
class Account:
    def __init__(self, engine): self.engine=engine
    def listMailboxes(self, ref, wildcard):
        if not getattr(self.engine,'hierarchy_known',True):
            # A partial LIST would make the native cache prune valid folders.
            raise imap4.MailboxException('Folder discovery is still warming up')
        pattern=imap4.wildcardToRegexp(wildcard,'/')
        return [(f['name'],FolderInfo(f['name'])) for f in self.engine.store.folders(self.engine.key)
                if f['remote'] in self.engine.visible_ids and pattern.match(f['name'])]
    def select(self, name, rw=True):
        if isinstance(name,bytes): name=name.decode('imap4-utf-7')
        row=next((f for f in self.engine.store.folders(self.engine.key)
                  if f['remote'] in self.engine.visible_ids and f['name'].upper()==name.upper()),None)
        return Mailbox(self.engine,row,rw) if row else None
    def isSubscribed(self, name): return True
    def subscribe(self, name): pass
    def unsubscribe(self, name): raise imap4.MailboxException('Subscriptions are fixed')
    def create(self,name):
        if not getattr(self.engine,'hierarchy_known',True):
            raise imap4.MailboxException('Folder discovery is still warming up')
        if isinstance(name,bytes):name=name.decode('ascii')
        if name not in ('Archive','Archives','Junk','Spam'):
            raise imap4.MailboxException('Only mail archive/spam folder creation is supported')
        def create():
            with self.engine.lock:
                remote=self.engine.transport.create_folder(name)
                self.engine.store.add_folder(self.engine.key,name,remote)
                self.engine.visible_ids.add(remote)
                self.engine.persist_visibility()
            return True
        return threads.deferToThread(create)
    def addMailbox(self,*args): raise imap4.MailboxException('Operation is not supported')
    delete=addMailbox
    rename=addMailbox
    def getPersonalNamespaces(self): return [('', '/')]
    def getSharedNamespaces(self): return None
    def getUserNamespaces(self): return None


@implementer(imap4.IMailboxInfo)
class FolderInfo:
    def __init__(self,name):self.name=name
    def getHierarchicalDelimiter(self):return '/'
    def getFlags(self):
        role={'Sent':'\\Sent','Trash':'\\Trash','Spam':'\\Junk','Archive':'\\Archive','Drafts':'\\Drafts'}
        return [role[self.name]] if self.name in role else []


class ImapServer(imap4.IMAP4Server):
    def _cbSelectWork(self,mbox,cmdName,tag):
        # Twisted's base SELECT omits this response. Comail uses it as the
        # bounded receive watermark; it must be present even for empty folders.
        if mbox is not None:
            if self.mbox is not None and self.mbox is not mbox:
                self.mbox.removeListener(self)
            self.selected_uidnext=mbox.getUIDNext()
            self.selected_count=mbox.getMessageCount()
            self.sendPositiveResponse(None,b'[UIDNEXT %d]'%self.selected_uidnext)
        return super()._cbSelectWork(mbox,cmdName,tag)

    def do_IDLE(self,tag):
        super().do_IDLE(tag)
        if self.mbox is None:
            return
        try:
            current=self.mbox.getUIDNext()
            count=self.mbox.getMessageCount()
        except imap4.MailboxException:
            self.transport.loseConnection()
            return
        if count-self.selected_count < current-self.selected_uidnext:
            self.transport.loseConnection()
        elif current!=self.selected_uidnext:
            self.newMessages(count,None)
            self.selected_count=count
            self.selected_uidnext=current
    select_IDLE=(do_IDLE,)
    def do_CREATE(self,tag,name):
        name=imap4._parseMbox(name)
        def done(created):
            if created:self.sendPositiveResponse(tag,b'Mailbox created')
            else:self.sendNegativeResponse(tag,b'Mailbox could not be created')
        def failed(failure):self.sendNegativeResponse(tag,b'Mailbox creation failed')
        defer.maybeDeferred(self.account.create,name).addCallbacks(done,failed)
    auth_CREATE=(do_CREATE,imap4.IMAP4Server.arg_finalastring)
    select_CREATE=auth_CREATE
    def capabilities(self):
        caps=super().capabilities()
        caps[b'IDLE']=None
        caps[b'MOVE']=None
        return caps
    def authenticateLogin(self, user, passwd):
        key=user.decode('ascii','replace')
        engine=self.factory.engines.get(key)
        if not engine or not hmac.compare_digest(passwd,engine.config['token'].encode()):
            raise UnauthorizedLogin()
        if hasattr(engine, 'sessions'):
            engine.sessions.add(self)
        return imap4.IAccount,Account(engine),lambda:None
    def spewMessage(self, id, msg, query, uid):
        # A metadata-only identity check must not download the MIME. Omit
        # unavailable sizes so a consumer requiring an exact match fails closed.
        if msg.cached_size == -1:
            query=[q for q in query if q.type!='rfc822size']
        return super().spewMessage(id,msg,query,uid)
    def do_FETCH(self, tag, messages, query, uid=0):
        self.mbox.size_fetch=any(q.type=='rfc822size' for q in query)
        self.mbox.full_fetch=any(q.type in ('rfc822','rfc822text','bodystructure') or
            (q.type=='body' and q.header is None) for q in query)
        return super().do_FETCH(tag,messages,query,uid)
    select_FETCH=(do_FETCH,imap4.IMAP4Server.arg_seqset,imap4.IMAP4Server.arg_fetchatt)
    def do_SEARCH(self,tag,charset,query,uid=0):
        def contains(items, terms):
            return any(contains(x,terms) if isinstance(x,list) else
                (isinstance(x,bytes) and x.upper() in terms) for x in items)
        if contains(query,(b'LARGER',b'SMALLER',b'BODY',b'TEXT')):
            self.sendNegativeResponse(tag,b'Full content searches are not available')
            return
        self.mbox.size_fetch=False
        self.mbox.full_fetch=False
        return super().do_SEARCH(tag,charset,query,uid)
    select_SEARCH=(do_SEARCH,imap4.IMAP4Server.opt_charset,imap4.IMAP4Server.arg_searchkeys)
    def do_MOVE(self,tag,messages,mailbox,uid=0):
        source=self.mbox
        if not source.rw:
            self.sendNegativeResponse(tag,b'Mailbox is read-only');return
        target=self.account.select(mailbox)
        if target is None:
            self.sendNegativeResponse(tag,b'Destination does not exist');return
        if source.folder()['remote']==LOCAL_DRAFTS or target.folder()['remote']==LOCAL_DRAFTS:
            self.sendNegativeResponse(tag,b'Drafts are stored locally by the client');return
        def move():
            with source.engine.lock:
                rows=source.rows()
                messages.last=max((r['uid'] for r in rows),default=0) if uid else len(rows)
                selected=[(seq,row) for seq,row in enumerate(rows,1) if (row['uid'] if uid else seq) in messages]
                if len(selected)>1: raise imap4.MailboxException('Move one message per operation')
                if not selected:return None
                if target.folder_id==source.folder_id:return None
                seq,row=selected[0]
                remote=source.engine.transport.move(source.folder(),row,target.folder())
                source.engine.store.moved(source.folder(),row,target.folder(),remote)
                return seq
        def done(seq):
            if seq is not None:self.sendUntaggedResponse(str(seq).encode()+b' EXPUNGE')
            self.sendPositiveResponse(tag,b'MOVE complete')
        def failed(failure):self.sendNegativeResponse(tag,b'MOVE could not complete; refresh the mailbox before retrying')
        threads.deferToThread(move).addCallbacks(done,failed)
    select_MOVE=(do_MOVE,imap4.IMAP4Server.arg_seqset,imap4.IMAP4Server.arg_finalastring)
    def do_UID(self,tag,command,line):
        if command.upper()==b'MOVE':
            self.dispatchCommand(tag,b'MOVE',line,uid=1)
        else:
            super().do_UID(tag,command,line)
    select_UID=(do_UID,imap4.IMAP4Server.arg_atom,imap4.IMAP4Server.arg_line)


def envelope_mime(raw, recipients, sender):
    """Make EAS MIME recipients exactly match the authenticated SMTP envelope."""
    msg=BytesParser(policy=email.policy.compat32.clone(linesep='\r\n')).parsebytes(raw)
    visible=set()
    wanted={a.casefold() for a in recipients}
    for header in ('To','Cc'):
        addresses=email.utils.getaddresses(msg.get_all(header,[]))
        keep=[(name,address) for name,address in addresses if address.casefold() in wanted]
        visible.update(address.casefold() for _,address in keep)
        if header in msg: del msg[header]
        if keep: msg[header]=', '.join(email.utils.formataddr(x) for x in keep)
    for header in ('Bcc','Resent-To','Resent-Cc','Resent-Bcc','Resent-From','Sender','From'):
        while header in msg: del msg[header]
    msg['From']=sender
    hidden=[address for address in recipients if address.casefold() not in visible]
    if hidden: msg['Bcc']=', '.join(hidden)
    return msg.as_bytes()


class SmtpServer(LineReceiver):
    MAX_LENGTH=1024*1024
    def connectionMade(self):
        self.secure=False
        self.engine=None
        self.login_stage=None
        self.reset()
        self.sendLine(b'220 MostMail local Exchange adapter')
    def reset(self):
        self.recipients=[]
        self.sender=None
        self.data_mode=False
        self.lines=[]
        self.size=0
    def lineReceived(self,line):
        if self.data_mode:
            if line==b'.':
                self.data_mode=False
                raw=b'\r\n'.join(self.lines)+b'\r\n'
                self.transport.pauseProducing()
                d=threads.deferToThread(self.engine.send,raw,self.recipients)
                def done(result):
                    self.sendLine(b'250 Exchange accepted message' if result else b'451 Delivery could not be confirmed; inspect sent mail before retrying')
                    self.reset();self.transport.resumeProducing()
                d.addCallbacks(done,lambda failure:done(False))
            else:
                self.size+=len(line)+2
                if self.size>32*1024*1024:
                    self.sendLine(b'552 Message exceeds 32 MiB');self.transport.loseConnection();return
                self.lines.append(line[1:] if line.startswith(b'..') else line)
            return
        if self.login_stage:
            try:
                data=base64.b64decode(line,validate=True)
                if self.login_stage=='username':
                    self.login_user=data;self.login_stage='password';self.sendLine(b'334 UGFzc3dvcmQ6');return
                self.authenticate(self.login_user,data)
            except Exception: self.sendLine(b'535 Authentication failed')
            self.login_stage=None
            return
        command,_,argument=line.partition(b' ')
        command=command.upper()
        if command in (b'EHLO',b'HELO'):
            self.sendLine(b'250-MostMail')
            self.sendLine(b'250-SIZE 33554432')
            self.sendLine(b'250 AUTH PLAIN LOGIN' if self.secure else b'250 STARTTLS')
        elif command==b'STARTTLS' and not self.secure:
            self.sendLine(b'220 Begin TLS')
            self.transport.startTLS(self.factory.context)
            self.secure=True;self.engine=None;self.reset()
        elif command==b'AUTH' and self.secure:
            method,_,response=argument.partition(b' ')
            if method.upper()==b'PLAIN' and response:
                try:
                    _,user,password=base64.b64decode(response,validate=True).split(b'\0',2)
                    self.authenticate(user,password)
                except Exception: self.sendLine(b'535 Authentication failed')
            elif method.upper()==b'LOGIN':
                if response:
                    try: self.login_user=base64.b64decode(response,validate=True)
                    except Exception: self.sendLine(b'535 Authentication failed');return
                    self.login_stage='password';self.sendLine(b'334 UGFzc3dvcmQ6')
                else:
                    self.login_stage='username';self.sendLine(b'334 VXNlcm5hbWU6')
            else: self.sendLine(b'504 Authentication mechanism unsupported')
        elif command==b'QUIT':
            self.sendLine(b'221 Goodbye');self.transport.loseConnection()
        elif command==b'RSET': self.reset();self.sendLine(b'250 Reset')
        elif command==b'NOOP': self.sendLine(b'250 OK')
        elif self.engine is None: self.sendLine(b'530 Authentication required')
        elif command==b'MAIL' and argument.upper().startswith(b'FROM:'):
            if not self.engine.ready or self.engine.error:
                self.sendLine(b'451 Exchange temporarily unavailable; retry later');return
            address=email.utils.parseaddr(argument[5:].decode('ascii','replace'))[1]
            if address.casefold()!=self.engine.config['email'].casefold():
                self.sendLine(b'553 Envelope sender must match account');return
            self.reset();self.sender=address;self.sendLine(b'250 Sender accepted')
        elif command==b'RCPT' and self.sender and argument.upper().startswith(b'TO:'):
            address=email.utils.parseaddr(argument[3:].decode('ascii','replace'))[1]
            if not address or '@' not in address or len(self.recipients)>=100:
                self.sendLine(b'553 Invalid recipient');return
            self.recipients.append(address);self.sendLine(b'250 Recipient accepted')
        elif command==b'DATA' and self.recipients:
            self.data_mode=True;self.sendLine(b'354 End with a dot')
        else: self.sendLine(b'502 Command unsupported')
    def authenticate(self,user,password):
        engine=self.factory.engines.get(user.decode('ascii','replace'))
        if engine and hmac.compare_digest(password,engine.config['token'].encode()):
            if hasattr(engine, 'sessions'):
                engine.sessions.add(self)
            self.engine=engine;self.sendLine(b'235 Authenticated')
        else: self.sendLine(b'535 Authentication failed')


class Engine:
    def __init__(self,key,config,store):
        self.key=key;self.config=config;self.store=store
        self.lock=threading.RLock();self.ready=False;self.error=None;self.busy=False
        self.content_reads=ContentReads()
        self.watchers=weakref.WeakSet()
        self.sessions=weakref.WeakSet()
        self.next_hierarchy=0
        self.next_other=0
        self.other_cursor=0
        # Native drafts need a real local folder identity, including offline.
        # EAS 14.1 cannot synchronize server drafts; this mailbox stays empty on
        # IMAP and draft bodies remain in the native application's database.
        self.store.add_folder(key,'Drafts',LOCAL_DRAFTS)
        previous=store.get_meta(key+'.visible_folders')
        self.hierarchy_known=previous is not None
        self.visible_ids=(set(previous) if previous is not None else set())|{LOCAL_DRAFTS}
        self.transport=(EwsTransport if config['protocol']=='ews' else EasTransport)(key,config['deviceId'],store)
    def persist_visibility(self):
        self.store.set_meta(self.key+'.visible_folders',sorted(self.visible_ids))

    def discover(self):
        with self.lock:
            discovered=list(self.transport.folders())+[('Drafts',LOCAL_DRAFTS)]
            for name,remote in discovered: self.store.add_folder(self.key,name,remote)
            self.visible_ids={remote for _,remote in discovered}
            self.persist_visibility()
            self.hierarchy_known=True
            self.next_hierarchy=time.monotonic()+90

    def announce(self, folder_id, count, validity, uidnext, removed=False):
        for mailbox in list(self.watchers):
            if mailbox.folder_id != folder_id:
                continue
            for listener in list(mailbox.listeners):
                if listener.mbox is not mailbox:
                    mailbox.removeListener(listener)
                elif removed or mailbox.validity != validity:
                    listener.transport.loseConnection()
                else:
                    listener.newMessages(count,None)
                    listener.selected_count=count
                    listener.selected_uidnext=uidnext

    def refresh_folder(self, folder):
        with self.lock:
            current=self.store.folder(folder['id'])
            before=self.store.counts(current['id'])[0]
            try:
                self.transport.refresh(current)
            finally:
                updated=self.store.folder(current['id'])
                count=self.store.counts(current['id'])[0]
                if before != count or any(updated[k] != current[k] for k in ('next_uid','validity')):
                    removed=count-before < updated['next_uid']-current['next_uid']
                    reactor.callFromThread(self.announce,current['id'],count,updated['validity'],updated['next_uid'],removed)

    def write_status(self):
        status={'account':self.key,'ready':self.ready,'error':self.error,
                'bodyDelayed':self.content_reads.delayed(),
                'messages':sum(self.store.counts(f['id'])[0] for f in self.store.folders(self.key)),
                'checkedAt':dt.datetime.now(dt.timezone.utc).isoformat()}
        temporary=ROOT/f'{self.key}-status.tmp'
        temporary.write_text(json.dumps(status))
        temporary.replace(ROOT/f'{self.key}-status.json')

    def refresh(self):
        def run(stage, action):
            try: action()
            except Exception as error:
                kind=type(error).__name__
                frames=traceback.extract_tb(error.__traceback__)[-5:]
                logging.warning('sync account=%s stage=%s error=%s frames=%s', self.key, stage, kind,
                    ' > '.join(f'{Path(frame.filename).name}:{frame.lineno}:{frame.name}' for frame in frames))
                return kind

        def visible():
            return [f for f in self.store.folders(self.key)
                    if f['remote'] in self.visible_ids and f['remote'] != LOCAL_DRAFTS]

        now=time.monotonic()
        discovery_error=None
        # EWS folder objects are process-local even when visibility is cached.
        if not self.hierarchy_known or (self.config['protocol']=='ews' and self.next_hierarchy==0):
            discovery_error=run('discover',self.discover)
        folders=visible()
        inbox=next((f for f in folders if f['name']=='INBOX'),None)
        if inbox:
            self.error=run('inbox',lambda:self.refresh_folder(inbox))
            self.ready=self.error is None
        else:
            self.ready=False
            self.error=discovery_error or 'InboxUnavailable'
        # Folder discovery and archive errors do not describe Inbox health.
        self.write_status()
        if self.hierarchy_known and now>=self.next_hierarchy:
            self.next_hierarchy=now+30
            run('background-discover',self.discover)
            return
        if self.ready and now>=self.next_other:
            self.next_other=now+8
            sent=next((f for f in folders if f['name']=='Sent'),None)
            others=[f for f in folders if f['name'] not in ('INBOX','Sent')]
            # Run at most one background operation between Inbox checks.
            # Keep Sent on every other turn even in a large folder tree.
            folder=sent
            if others and (sent is None or self.other_cursor % 2):
                index=self.other_cursor if sent is None else self.other_cursor//2
                folder=others[index % len(others)]
            self.other_cursor+=1
            if folder:
                run('background-folder',lambda:self.refresh_folder(folder))

    def tick(self, poll_pool):
        if self.busy: return
        self.busy=True
        d=threads.deferToThreadPool(reactor,poll_pool,self.refresh)
        def finish(result):
            self.busy=False
            if isinstance(result,Failure):
                logging.warning('sync account=%s stage=poll error=%s', self.key, result.type.__name__)
        d.addBoth(finish)
    def send(self,raw,recipients):
        with self.lock:
            metadata=BytesParser(policy=email.policy.compat32).parsebytes(raw,headersonly=True)
            operation=metadata.get('X-MostMail-Operation-ID')
            if not operation or len(operation)!=32 or any(c not in '0123456789abcdef' for c in operation):
                return False
            raw=envelope_mime(raw,recipients,self.config['email'])
            digest=hashlib.sha256((self.key+':'+operation).encode()).hexdigest()
            with self.store.transaction() as db:
                prior=db.execute('SELECT * FROM sends WHERE account=? AND digest=?',(self.key,digest)).fetchone()
                if prior:
                    if prior['state']=='accepted': return True
                    # An explicit local recovery may authorize exactly one EAS
                    # retry. Preserve ClientId so Exchange's 118 deduplication
                    # applies even if the first response was lost. Nothing
                    # automatically authorizes unknown results, including EWS.
                    if self.config['protocol']!='eas' or prior['state']!='retry_authorized': return False
                    client_id=prior['client_id']
                    claimed=db.execute("UPDATE sends SET state='pending' WHERE account=? AND digest=? AND state='retry_authorized'",(self.key,digest))
                    if claimed.rowcount!=1: return False
                else:
                    client_id=uuid.uuid4().hex
                    db.execute('INSERT INTO sends VALUES(?,?,?,?)',(self.key,digest,client_id,'pending'))
            try:
                self.transport.send(raw,client_id)
                state='accepted'
            except Exception:
                state='unconfirmed'
            with self.store.transaction() as db:
                db.execute('UPDATE sends SET state=? WHERE account=? AND digest=?',(state,self.key,digest))
            return state=='accepted'


def serve():
    """The parent supplies the active account IDs. No profile discovery by glob."""
    import sys
    from profiles import initialize, credential, profile_path
    initialize(renew=True)
    context=ssl.PrivateCertificate.loadPEM(
        (ROOT/'server.pem').read_bytes()+unprotect(ROOT/'server-key.dpapi')).options()
    engines={}
    api=MailApi(engines)
    for factory_type,port,secure in [(ImapServer,27993,True),(SmtpServer,27587,False)]:
        factory=protocol.Factory()
        factory.protocol=factory_type
        factory.engines=engines
        factory.context=context
        if secure:
            reactor.listenSSL(port,factory,context,interface='127.0.0.1')
        else:
            reactor.listenTCP(port,factory,interface='127.0.0.1')
    reactor.listenSSL(27994,AddressBookSite(api),context,interface='127.0.0.1')
    pool=ThreadPool(minthreads=1,maxthreads=12,name='Exchange polling')
    pool.start()
    reactor.addSystemEventTrigger('after','shutdown',pool.stop)
    targets=set()
    pending=set()
    loops={}

    def load(key):
        cfg=credential(key)
        return Engine(key,cfg,Store(ROOT/(key+'.sqlite3')))

    def loaded(result, key):
        pending.discard(key)
        if key not in targets or isinstance(result,Failure):
            return
        user='mostmail-'+key
        engines[user]=result
        api.books[user]=AddressBook(result)
        loops[key]=task.LoopingCall(result.tick,pool)
        loops[key].start(6,now=True)
        (ROOT/(key+'.ready')).write_text(str(os.getpid()),encoding='ascii')

    def reconcile():
        for key in targets.difference(loops,pending):
            pending.add(key)
            threads.deferToThread(load,key).addBoth(loaded,key)

    def retire(engine):
        # Let an outstanding poll finish writing its status before the parent
        # removes that file. Never block the reactor or other mailboxes.
        if engine.busy:
            reactor.callLater(0.25,retire,engine)
            return
        def close():
            with engine.lock, engine.store.lock:
                engine.store.db.close()
            (ROOT/(engine.key+'.ready')).unlink(missing_ok=True)
        threads.deferToThread(close)

    def update(keys):
        targets.clear()
        targets.update(keys)
        for key in set(loops).difference(targets):
            loops.pop(key).stop()
            user='mostmail-'+key
            engine=engines.pop(user)
            api.books.pop(user,None)
            for session in list(engine.sessions):
                session.transport.loseConnection()
            retire(engine)
        reconcile()

    def watch():
        try:
            for line in sys.stdin.buffer:
                keys=json.loads(line)
                for key in keys:
                    profile_path(key)
                reactor.callFromThread(update,keys)
        finally:
            # Closing the parent's pipe also handles a crash or forced exit.
            reactor.callFromThread(reactor.stop)

    task.LoopingCall(reconcile).start(20,now=False)
    reactor.callWhenRunning(threading.Thread(target=watch,daemon=True).start)
    reactor.run()
