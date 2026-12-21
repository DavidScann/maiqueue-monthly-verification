"""Check TLS 1.2 handshakes through the gateway with synthetic launch tickets.

Usage: python3 gateway/smoke.py https://gateway.example maimai.ticket chunithm.ticket
The files must contain signed synthetic tokens. No HTTP request is sent to a game.
"""
import asyncio
import json
from pathlib import Path
import ssl
import sys
from urllib.parse import urlsplit

from websockets.asyncio.client import connect


async def handshake(origin, ticket, host):
    async with connect('wss://' + urlsplit(origin).netloc + '/browser-relay',
                       origin=origin, compression=None, proxy=None,
                       open_timeout=10, close_timeout=2) as ws:
        await ws.send(json.dumps({'ticket': ticket, 'host': host}))
        if json.loads(await ws.recv()).get('ready') is not True:
            raise RuntimeError('Relay denied')
        incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        ctx = ssl.create_default_context()
        ctx.maximum_version = ssl.TLSVersion.TLSv1_2
        conn = ctx.wrap_bio(incoming, outgoing, server_hostname=host)
        while True:
            try:
                conn.do_handshake()
                while outgoing.pending:
                    await ws.send(outgoing.read())
                return conn.version()
            except ssl.SSLWantReadError:
                while outgoing.pending:
                    await ws.send(outgoing.read())
                incoming.write(await ws.recv())


async def main(origin, maimai, chunithm):
    origin = origin.rstrip('/')
    url = urlsplit(origin)
    if url.scheme != 'https' or not url.hostname or url.username or url.password or url.path or url.query or url.fragment:
        raise ValueError('Use the HTTPS origin without a path')
    passed = True
    for path, host in [(maimai, 'maimaidx-eng.com'), (chunithm, 'chunithm-net-eng.com'),
                       (maimai, 'lng-tgk-aime-gw.am-all.net')]:
        try:
            result = await asyncio.wait_for(handshake(origin, Path(path).read_text().strip(), host), 30)
            print(host, result, 'certificate verified', flush=True)
        except Exception as error:
            passed = False
            print(host, type(error).__name__, flush=True)
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(asyncio.run(main(*sys.argv[1:])))
