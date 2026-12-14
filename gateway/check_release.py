#!/usr/bin/env python3
"""Validate a managed verifier release using only public GETs and the built gateway/dist.
Requires Python 3.10+, brotli 1.2+ and Node. Use --offline for local preflight.
No browser state, tickets, cookies or redirects are used. JSON reports omit response
text, raw header values and exception details. --out creates a new file only.
"""
import argparse
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
from html.parser import HTMLParser
import http.client
import json
from pathlib import Path
import re
import subprocess
import sys
import zlib

import brotli


TYPES = {'.html': {'text/html'}, '.css': {'text/css'}, '.txt': {'text/plain'},
         '.wasm': {'application/wasm'}, '.js': {'application/javascript', 'text/javascript'}}
HEADERS = {'cross-origin-opener-policy': 'same-origin',
           'cross-origin-embedder-policy': 'require-corp',
           'cross-origin-resource-policy': 'same-origin',
           'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'}
ENCODINGS = {'.br': 'br', '.gz': 'gzip'}
VERSIONED = re.compile(r'/browser/(?:assets/[\w.-]+\.(?:js|css)|tlsn-wasm/[a-f0-9]{16}/(?:tlsn_wasm\.js|\d+\.wasm))')
PUBLIC = re.compile(r'/(?:challenge\.html|challenge/(?:launcher\.js|style\.css)|browser/(?:index\.html|THIRD_PARTY_NOTICES\.txt|assets/[\w.-]+\.(?:css|js)|tlsn-wasm/(?:[a-f0-9]{16}/)?(?:tlsn_wasm\.js|tlsn_wasm_bg\.wasm|\d+\.wasm|snippets/[\w.-]+/js/spawn\.js)))', re.ASCII)


class Invalid(Exception):
    pass


def require(test, reason):
    if not test:
        raise Invalid(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def decode(data, encoding, size):
    if encoding == 'identity':
        return data
    if encoding == 'br':
        stream = brotli.Decompressor()
        raw = stream.process(data, output_buffer_limit=size + 1)
        require(stream.is_finished(), 'brotli_incomplete_or_oversize')
    else:
        require(encoding == 'gzip', 'unsupported_encoding')
        stream = zlib.decompressobj(zlib.MAX_WBITS | 16)
        raw = stream.decompress(data, size + 1)
        require(stream.eof and not stream.unused_data, 'gzip_incomplete_or_oversize')
    require(len(raw) <= size, 'oversize')
    return raw


class Page(HTMLParser):
    def __init__(self, data, files):
        super().__init__()
        self.scripts, self.styles, self.meta = [], [], {}
        self.feed(data.decode('utf-8'))
        self.close()
        require(self.meta.get('referrer') == 'no-referrer', 'html_referrer')
        require('width=device-width' in self.meta.get('viewport', ''), 'mobile_viewport')
        require(len(self.scripts) == 1 and self.scripts[0].get('src') in files, 'html_script')
        require(self.styles and all(path in files for path in self.styles), 'html_styles')
        self.script = self.scripts[0]

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'meta':
            self.meta[a.get('name')] = a.get('content', '')
        if tag == 'script':
            self.scripts.append(a)
        if tag == 'link' and a.get('rel') == 'stylesheet':
            self.styles.append(a.get('href'))


def read_release(dist, require_cfasync=False):
    files, compressed = {}, {}
    for file in sorted(dist.rglob('*')):
        require(not file.is_symlink(), 'dist_symlink')
        if file.is_dir():
            continue
        require(file.is_file(), 'unexpected_file_type')
        path = '/' + file.relative_to(dist).as_posix()
        suffix = file.suffix if file.suffix in ENCODINGS else ''
        route = path.removesuffix(suffix)
        require(PUBLIC.fullmatch(route) and '..' not in route, 'unexpected_asset_path')
        if suffix:
            require(VERSIONED.fullmatch(route), 'unversioned_sidecar')
            compressed[path] = file.read_bytes()
        else:
            files[route] = file.read_bytes()
    for path, raw in compressed.items():
        suffix = Path(path).suffix
        source = files.get(path.removesuffix(suffix))
        require(source and decode(raw, ENCODINGS[suffix], len(source)) == source, 'sidecar_mismatch')
    launch = Page(files['/challenge.html'], files)
    require(launch.script['src'] == '/challenge/launcher.js' and '/challenge/style.css' in launch.styles, 'launcher_bundle')
    page = Page(files['/browser/index.html'], files)
    entry = page.script['src']
    require(page.script.get('type') == 'module' and entry.endswith('.js') and VERSIONED.fullmatch(entry), 'browser_module')
    cfasync = page.script.get('data-cfasync') == 'false'
    require(cfasync or not require_cfasync, 'missing_cfasync_opt_out')
    workers = [p for p in files if p.startswith('/browser/assets/prover.worker-') and p.endswith('.js') and p.encode() in files[entry]]
    require(len(workers) == 1, 'prover_reference')
    worker = workers[0]
    versions = [p.split('/')[3] for p in files if p.endswith('/tlsn_wasm.js') and VERSIONED.fullmatch(p) and p.split('/')[3].encode() in files[worker]]
    require(len(versions) == 1, 'loader_reference')
    base = '/browser/tlsn-wasm/' + versions[0] + '/'
    loader = base + 'tlsn_wasm.js'
    chunks = [p for p in files if p.startswith(base) and p.endswith('.wasm') and VERSIONED.fullmatch(p)]
    if chunks:
        require(b'web_spawn_start_worker' in files[loader] and b'snippets/' not in files[loader], 'standalone_loader')
        parts, body = [], bytearray()
        for i in range(len(chunks)):
            part = files[base + str(i) + '.wasm']
            body.extend(part)
            digest = base64.b64encode(hashlib.sha256(part).digest()).decode()
            parts.append({'size': len(part), 'integrity': 'sha256-' + digest})
        actual = re.findall(rb'sha256-[A-Za-z0-9+/]{43}=', files[worker])
        require(actual == [part['integrity'].encode() for part in parts], 'worker_part_integrity')
        manifest = json.dumps(parts, separators=(',', ':')).encode()
        require(versions[0] == sha(files[loader] + manifest)[:16], 'wasm_version')
        for path in (loader, worker, entry, *page.styles, *chunks):
            require(all(path + suffix in compressed for suffix in ENCODINGS), 'missing_sidecar')
    else:
        body = files[base + 'tlsn_wasm_bg.wasm']
    valid = subprocess.run(['node', '-e', "process.exit(WebAssembly.validate(require('node:fs').readFileSync(0)) ? 0 : 1)"],
                           input=body, capture_output=True, timeout=20)
    require(valid.returncode == 0, 'wasm_validation')
    summary = dict(assets=len(files), sidecars=len(compressed), entry=entry, worker=worker,
                   cfasyncDisabled=cfasync, loader=loader, wasmParts=len(chunks), wasmBytes=len(body),
                   wasmSHA256=sha(body), releaseSHA256=sha(json.dumps({p: sha(b) for p, b in {**files, **compressed}.items()}, sort_keys=True).encode()))
    return files, compressed, summary


def checks(files, compressed, loader):
    for path, source in files.items():
        route = '/challenge' if path == '/challenge.html' else path
        yield route, 'identity', 200, source
        for suffix, encoding in ENCODINGS.items():
            if path + suffix in compressed:
                yield route, encoding, 200, source
    for path in ('/browser', '/browser/'):
        yield path, 'identity', 200, files['/browser/index.html']
    yield '/health', 'identity', 200, None
    yield loader + '?retry=1', 'identity', 200, files[loader]
    if loader + '.br' in compressed:
        yield loader + '?retry=2', 'br', 200, files[loader]
    for path in (loader + '?retry=0', loader + '?retry=1&retry=2', '/challenge?retry=1'):
        yield path, 'identity', 400, b''
    for path in ('/challenge.html', loader + '.br', loader + '.gz'):
        yield path, 'identity', 404, b''


def csp(host):
    return {"default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self'",
            "connect-src 'self' wss://" + host, "img-src 'self' blob: data:", "style-src 'self' 'unsafe-inline'",
            "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"}


def inspect(host, case):
    route, encoding, status, source = case
    path = route.partition('?')[0]
    failures = []
    row = dict(path=route, requested=encoding, errors=failures)
    conn = http.client.HTTPSConnection(host, timeout=35)
    try:
        conn.request('GET', route, headers={'Accept-Encoding': encoding})
        res = conn.getresponse()
        row['status'] = res.status
        require(res.status == status, 'status')
        get = res.getheader
        for name, expected in HEADERS.items():
            if get(name) != expected:
                failures.append(name)
        for name in ('set-cookie', 'access-control-allow-origin'):
            if get(name) is not None:
                failures.append(name)
        policy = [d.strip() for d in get('content-security-policy', '').split(';') if d.strip()]
        if set(policy) != csp(host) or len(policy) != len(set(policy)):
            failures.append('csp')
        reusable = status == 200 and VERSIONED.fullmatch(path)
        cache = {part.strip().lower() for part in get('cache-control', '').split(',')}
        if reusable:
            if cache != {'public', 'max-age=31536000', 'immutable'}:
                failures.append('cache')
            if 'accept-encoding' not in {v.strip().lower() for v in get('vary', '').split(',')}:
                failures.append('vary')
        elif 'no-store' not in cache:
            failures.append('cache')
        if status == 200:
            types = {'application/json'} if source is None else TYPES.get(Path(path).suffix, {'text/html'})
            if 'text/html' in types and 'no-transform' not in cache:
                failures.append('html_no_transform')
            if get('content-type', '').split(';')[0].strip().lower() not in types:
                failures.append('mime')
        actual = get('content-encoding', 'identity').strip().lower()
        row['received'] = actual if actual in ('br', 'gzip', 'identity') else 'other'
        if actual != encoding:
            failures.append('encoding')
        size = 1024 if source is None else len(source)
        raw = res.read(size + 65537)
        require(len(raw) <= size + 65536, 'wire_size')
        row['wireBytes'] = len(raw)
        data = decode(raw, actual, size)
        if status == 200:
            row.update(decodedBytes=len(data), sha256=sha(data))
        if source is None:
            require(json.loads(data) == {'ok': True, 'mode': 'managed-gateway'}, 'health')
        elif data != source:
            failures.append('bytes')
    except Invalid as exc:
        failures.append(str(exc))
    except Exception as exc:
        failures.append(type(exc).__name__)
    finally:
        conn.close()
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('dist', type=Path)
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--require-cfasync', action='store_true')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    origin = re.fullmatch(r'https://([a-z0-9.-]+)/?', args.origin)
    if not origin:
        parser.error('Use only an HTTPS hostname')
    host = origin.group(1)
    summary = dict(origin='https://' + host, startedAt=datetime.now(timezone.utc).isoformat(), offline=args.offline)
    rows = []
    try:
        files, compressed, info = read_release(args.dist, args.require_cfasync)
        summary.update(info)
        tasks = list(checks(files, compressed, info['loader']))
        summary['planned'] = len(tasks)
        if not args.offline:
            with ThreadPoolExecutor(max_workers=4) as pool:
                rows = list(pool.map(lambda case: inspect(host, case), tasks))
        bad = [r for r in rows if r['errors']]
        summary.update(requests=len(rows), checksByEncoding=dict(Counter(r['requested'] for r in rows)),
                       failures=len(bad), examples=bad[:3], passed=not bad)
    except Exception as exc:
        summary.update(passed=False, error=str(exc) if isinstance(exc, Invalid) else type(exc).__name__)
    summary['endedAt'] = datetime.now(timezone.utc).isoformat()
    if args.out:
        with args.out.open('x') as f:
            json.dump(dict(**summary, checks=rows), f, indent=2)
            f.write('\n')
    print(json.dumps(summary))
    return int(not summary['passed'])


if __name__ == '__main__':
    sys.exit(main())
