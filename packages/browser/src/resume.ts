import { CookieJar } from 'tough-cookie';
import { allowedUrl, canonicalCookies, GAMES, type Game } from './policy';
import { proofRoles, type ProofRole } from './proof-progress';

export interface Checkpoint {
  jar: CookieJar;
  blinder: Uint8Array<ArrayBuffer>;
  selection: string;
  reauths: number;
}
const utf8 = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export function selectionUrl(value: string, game: Game) {
  const u = allowedUrl(value, game);
  if (u.hostname !== GAMES[game].host || u.hash || u.pathname !== GAMES[game].home + 'record/playlogDetail/' ||
      (game === 'maimai' ? [...u.searchParams].length !== 1 || !u.searchParams.get('idx') : !!u.search))
    throw Error('Select a game play first');
  return u.href;
}
// Matches TLSN hash_plaintext. Only the blinded digest is sent to /status.
export async function commitment(header: string, blinder: Uint8Array) {
  const bytes = new Uint8Array([...utf8.encode(header), ...blinder]);
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}
// An opaque, ticket-specific envelope crosses the page's storage bridge.
// This protects the stored bytes in isolation, not against malicious page JS
// with access to both the URL fragment and this tab's sessionStorage.
async function encryptionKey(ticket: string) {
  const key = await crypto.subtle.digest('SHA-256', utf8.encode('maiqueue:resume:v1\n' + ticket));
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(ticket: string, expiresAt: number, checkpoint: Checkpoint) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { selection, jar, reauths, blinder } = checkpoint;
  const body = utf8.encode(JSON.stringify({ selection, expiresAt, reauths, jar: jar.serializeSync(), blinder: [...blinder] }));
  if (body.length > 48 * 1024) throw Error('Tab checkpoint too large');
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(ticket), body);
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext)));
}
export async function restore(ticket: string, expiresAt: number, game: Game, sealed?: string): Promise<Checkpoint | undefined> {
  if (!sealed || sealed.length > 66_000 || expiresAt <= Date.now()) return;
  try {
    const bytes = decode(sealed);
    const body = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await encryptionKey(ticket), bytes.slice(12));
    const saved = JSON.parse(new TextDecoder().decode(body));
    if (saved.expiresAt !== expiresAt || !Number.isInteger(saved.reauths) || saved.reauths < 0 || saved.reauths > 2 ||
        !Array.isArray(saved.blinder) || saved.blinder.length !== 16 ||
        !saved.blinder.every((n: number) => Number.isInteger(n) && n >= 0 && n <= 255)) return;
    const selection = selectionUrl(saved.selection, game);
    const jar = CookieJar.deserializeSync(saved.jar);
    canonicalCookies(await jar.getCookieString(selection), game);
    return { selection, jar, blinder: Uint8Array.from(saved.blinder), reauths: saved.reauths };
  } catch { return; }
}
export interface Progress {
  state: 'pending' | 'rejected' | 'submitted';
  completed?: ProofRole[];
  exhausted?: ProofRole[];
  delivering?: boolean;
}
export async function acceptedParts(origin: string, ticket: string, binding?: string): Promise<Progress> {
  const response = await fetch(new URL('/challenge/status', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ ticket, resumeV1: true, binding }),
  });
  if ([400, 401, 403, 410].includes(response.status)) throw Error('Challenge link expired');
  if (!response.ok) throw Error('Could not check saved progress. Please retry.');
  const data = await response.json();
  if (data?.state === 'submitted' || data?.state === 'rejected') return data;
  const valid = (roles: unknown) => Array.isArray(roles) && roles.every(r => proofRoles.includes(r));
  if (data?.state !== 'pending' || !valid(data.completed) || !valid(data.exhausted) || typeof data.delivering !== 'boolean')
    throw Error('Could not check saved progress. Please retry.');
  return data;
}

// Proof completion can race the final Edge write. Never spend an admission
// to recover an acknowledgement. A later retry starts with the same read.
export async function confirmPart(origin: string, ticket: string, binding: string, role: ProofRole, end: number) {
  const deadline = Math.min(Date.now() + 45_000, end);
  for (let n = 0; n < 10 && Date.now() < deadline; n++) {
    if (n) await new Promise(resolve => setTimeout(resolve, Math.min(500 * 2 ** n, 5000)));
    if (Date.now() >= deadline) break;
    let state: Progress;
    try {
      state = await acceptedParts(origin, ticket, binding);
    } catch (error) {
      if (error instanceof Error && error.message === 'Challenge link expired') throw error;
      continue;
    }
    if (state.state !== 'pending' || state.delivering || state.completed?.includes(role)) return;
  }
  if (Date.now() >= end) throw Error('Challenge link expired');
  throw Error('Could not confirm this proof. Retry to check saved progress.');
}
