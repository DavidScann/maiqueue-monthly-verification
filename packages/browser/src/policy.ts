import { proofResponse, type ProofResponse } from '../../plugins/src/proof-response';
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
export function canonicalCookies(value: string, game: Game) {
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
  // Only proof GETs omit optional cookies. Validate all pairs first, then
  // bind the exact remaining header across all three proofs. Leave the jar intact.
  // CHUNITHM requires the friend list even on its own account page.
  if (game === 'maimai') pairs.delete('friendCodeList');
  pairs.delete('_t');
  const cookie = [...pairs]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (cookie.length > 4096) throw Error('Game session is too large');
  return cookie;
}
// Mirrors the native request binding and reveals only HTTP response framing.
export function bindingPlan(sent: Uint8Array, recv: Uint8Array | ProofResponse) {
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
  const response = recv instanceof Uint8Array ? proofResponse(recv) : recv;
  reveal.recv.push(...response.framing);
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
