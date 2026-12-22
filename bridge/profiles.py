"""Initialize per-user TLS and bridge credentials without exposing secrets."""
import datetime as dt
import ipaddress
import json
import re
from urllib.parse import urlsplit
import os
import secrets
import subprocess
from pathlib import Path
import win32api
import win32crypt
import win32security
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

ROOT=Path(os.environ["LOCALAPPDATA"])/"MostMailDesktop/Exchange"


def protect(path,data):
    path.write_bytes(win32crypt.CryptProtectData(data,'MostMail',None,None,None,0))

def initialize(renew=False):
    root=ROOT
    root.mkdir(parents=True,exist_ok=True)
    sid=win32security.ConvertSidToStringSid(win32security.GetTokenInformation(
        win32security.OpenProcessToken(win32api.GetCurrentProcess(),win32security.TOKEN_QUERY),
        win32security.TokenUser)[0])
    subprocess.run(['icacls',str(root),'/inheritance:r','/grant:r',f'*{sid}:(OI)(CI)F',
                    '*S-1-5-18:(OI)(CI)F'],check=True,capture_output=True)

    if all((root/name).exists() for name in ('ca.der','server.pem','server-key.dpapi')):
        cert=x509.load_pem_x509_certificate((root/'server.pem').read_bytes())
        if not renew or cert.not_valid_after_utc > dt.datetime.now(dt.timezone.utc)+dt.timedelta(days=3):
            return

    now=dt.datetime.now(dt.timezone.utc)
    ca_key=rsa.generate_private_key(public_exponent=65537,key_size=3072)
    ca_name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'MostMail local bridge CA')])
    ca=(x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
        .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now-dt.timedelta(days=1)).not_valid_after(now+dt.timedelta(days=1825))
        .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
        .add_extension(x509.KeyUsage(False,False,False,False,False,True,True,False,False),critical=True)
        .sign(ca_key,hashes.SHA256()))
    key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'MostMail loopback adapter')])
    cert=(x509.CertificateBuilder().subject_name(name).issuer_name(ca_name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now-dt.timedelta(days=1)).not_valid_after(now+dt.timedelta(days=730))
        .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
        .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]),critical=False)
        .sign(ca_key,hashes.SHA256()))
    (root/'ca.der').write_bytes(ca.public_bytes(serialization.Encoding.DER))
    (root/'ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (root/'server.pem').write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    protect(root/'server-key.dpapi',key.private_bytes(serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
    # The signing private key is discarded. No system root store is modified.


def profile_path(key):
    if not re.fullmatch(r'[0-9a-f]{32}', key):
        raise ValueError('Invalid account identifier')
    return ROOT/(key+'.dpapi')


def credential(key):
    secret = win32crypt.CryptUnprotectData(profile_path(key).read_bytes(), None, None, None, 0)[1]
    return json.loads(secret)


def endpoint(server, protocol):
    paths = {'ews': '/EWS/Exchange.asmx', 'eas': '/Microsoft-Server-ActiveSync'}
    text = server.strip()
    if not text or '\\' in text or any(c.isspace() for c in text):
        raise ValueError('Invalid host')
    url = urlsplit(text if '://' in text else 'https://' + text)
    if (url.scheme != 'https' or not url.hostname or url.username is not None or
            url.password is not None or url.fragment or url.query or url.port == 0):
        raise ValueError('Expected HTTPS without credentials')
    path = url.path.rstrip('/')
    if not path or path.lower() == '/owa':
        path = paths[protocol]
    if not path.lower().endswith(paths[protocol].lower()) or '..' in path:
        raise ValueError('Unexpected Exchange path')
    return 'https://' + url.netloc + path


def probe(config):
    # Only folder discovery. Never send a message to test a connection.
    if config['protocol'] == 'eas':
        from eas import ActiveSync
        client = ActiveSync(config['endpoint'],config['username'],config['password'],config['deviceId'])
        folders = client.folders()
        if not any(f['type']==2 for f in folders):
            raise RuntimeError('Inbox unavailable')
        return {'key':client.hierarchy_key,'folders':client.folder_cache}
    from exchangelib import Account, Configuration, Credentials, DELEGATE, NTLM
    from exchangelib.protocol import BaseProtocol
    BaseProtocol.TIMEOUT = 30
    account = Account(config['email'],config=Configuration(service_endpoint=config['endpoint'],
        credentials=Credentials(config['username'],config['password']),auth_type=NTLM),
        autodiscover=False,access_type=DELEGATE)
    if not account.inbox.id:
        raise RuntimeError('Inbox unavailable')


def configure(args):
    protocol = args['protocol']
    config = dict(protocol=protocol, endpoint=endpoint(args['server'],protocol),
                  username=args['username'].strip(), password=args['password'],
                  email=args['email'].strip(), token=secrets.token_urlsafe(40))
    if not config['username'] or not config['password'] or '@' not in config['email']:
        raise ValueError('Missing account fields')
    initialize()
    # Reuse the device ID on retries to avoid consuming server partnership slots.
    device = ROOT/'device-id'
    if not device.exists():
        device.write_text(secrets.token_hex(15),encoding='ascii')
    config['deviceId'] = device.read_text(encoding='ascii').strip()
    hierarchy = probe(config)
    key = secrets.token_hex(16)
    if hierarchy:
        from storage import Store
        store = Store(ROOT/(key+'.sqlite3'))
        store.set_meta(key+'.hierarchy',hierarchy)
        store.db.close()
    path = profile_path(key)
    protect(path.with_suffix('.new'), json.dumps(config).encode())
    path.with_suffix('.new').replace(path)
    return {'key':key, 'token':config['token']}
