export const AUTH_HOST = 'lng-tgk-aime-gw.am-all.net';
export const GAMES = {
  maimai: {
    host: 'maimaidx-eng.com',
    home: '/maimai-mobile/',
    records: '/maimai-mobile/record/',
    account: '/maimai-mobile/friend/userFriendCode/',
  },
  chunithm: {
    host: 'chunithm-net-eng.com',
    home: '/mobile/',
    records: '/mobile/record/playlog',
    account: '/mobile/index.php/friend/search/',
  },
} as const;
export type Game = keyof typeof GAMES;
export function allowedUrl(value: string, game: Game) {
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    u.port ||
    u.username ||
    u.password ||
    ![GAMES[game].host, AUTH_HOST].includes(u.hostname)
  )
    throw Error('The game requested an unsupported login destination');
  return u;
}
export function canonicalCookies(value: string) {
  const pairs = new Map<string, string>();
  for (const entry of value.split(';')) {
    const at = entry.indexOf('=');
    if (at < 1) throw Error('Invalid game session');
    const k = entry.slice(0, at).trim(),
      v = entry.slice(at + 1).trim();
    if (pairs.has(k) || !/^[-\w.]+$/.test(k) || /[^\x21-\x7e]|;/.test(v))
      throw Error('Ambiguous game session');
    pairs.set(k, v);
  }
  if (!pairs.has('userId')) throw Error('Game sign-in is incomplete');
  const cookie = [...pairs]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (cookie.length > 4096) throw Error('Game session is too large');
  return cookie;
}
// Mirrors the native request binding and reveals only HTTP response framing.
export function bindingPlan(sent: Uint8Array, recv: Uint8Array) {
  const text = new TextDecoder().decode(sent);
  const matches = [...text.matchAll(/\r\ncookie: ([^\r\n]*)(?=\r\n)/gi)];
  if (matches.length !== 1) throw Error('Request cookie binding missing');
  const match = matches[0],
    start = match.index! + 10,
    end = start + match[1].length;
  const reveal = {
    sent: [
      { start: 0, end: start },
      { start: end, end: sent.length },
    ],
    recv: [] as { start: number; end: number }[],
    server_identity: true,
  };
  const boundary = (at: number) => {
    for (let i = at; i + 1 < recv.length; i++) if (recv[i] === 13 && recv[i + 1] === 10) return i;
    throw Error('Invalid response framing');
  };
  let at = 0,
    chunked = false;
  for (;;) {
    const end = boundary(at);
    const line = new TextDecoder().decode(recv.slice(at, end));
    if (/^set-cookie: /i.test(line)) {
      reveal.recv.push({ start: at, end: at + 12 }, { start: end, end: end + 2 });
    } else {
      reveal.recv.push({ start: at, end: end + 2 });
    }
    at = end + 2;
    if (/^transfer-encoding: chunked$/i.test(line)) chunked = true;
    if (!line) break;
  }
  if (chunked)
    for (;;) {
      const end = boundary(at),
        line = new TextDecoder().decode(recv.slice(at, end));
      if (!/^[0-9a-f]+$/i.test(line)) throw Error('Unsupported chunk size');
      const size = parseInt(line, 16);
      reveal.recv.push({ start: at, end: end + 2 });
      at = end + 2;
      const stop = at + size;
      if (stop + 2 > recv.length || recv[stop] !== 13 || recv[stop + 1] !== 10)
        throw Error('Invalid chunk boundary');
      reveal.recv.push({ start: stop, end: stop + 2 });
      at = stop + 2;
      if (!size) {
        if (at !== recv.length) throw Error('Multiple responses');
        break;
      }
    }
  return { reveal, commit: { sent: [{ start, end, algorithm: 'SHA256' }], recv: [] } };
}

/** Follow CHUNITHM's small literal login bootstrap without executing scripts. */
export function bootstrapRedirect(html: string, current: string, game: Game): string | null {
  if (html.length >= 4096) return null;
  const matches = [...html.matchAll(/location\.href\s*=\s*(['"])([^'"\r\n\\]*)\1/g)];
  return matches.length === 1
    ? allowedUrl(new URL(matches[0][2].replace(/&amp;/g, '&'), current).href, game).href
    : null;
}
