"""Entry point for the Windows Exchange helper. Standard streams are private pipes."""
import json
import logging
import multiprocessing
import sys


def main():
    logging.disable(logging.CRITICAL)
    mode, = sys.argv[1:]
    if mode == 'check':
        import server
        from profiles import initialize, ROOT
        initialize()
        server.ssl.PrivateCertificate.loadPEM(
            (ROOT/'server.pem').read_bytes()+server.unprotect(ROOT/'server-key.dpapi')).options()
        print('ready')
    elif mode == 'configure':
        from profiles import configure
        try:
            result = configure(json.loads(sys.stdin.buffer.read(65536)))
        except Exception as error:
            kind = type(error).__name__
            reason = 'certificate' if 'ssl' in kind.lower() else 'server' if isinstance(error,ValueError) else 'connection'
            result = {'error':reason}
        sys.stdout.buffer.write(json.dumps(result).encode())
        sys.stdout.buffer.flush()
    elif mode == 'serve':
        from server import serve
        serve()
    else:
        raise SystemExit(2)


if __name__ == '__main__':
    multiprocessing.freeze_support()
    main()
