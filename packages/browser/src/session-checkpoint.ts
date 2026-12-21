// Only the worker opens the envelope. The page handles ciphertext and the
// ticket expiry. This cannot protect against code running on this origin.
const encoder = new TextEncoder();
const limit = 48 * 1024;
async function checkpointKey(ticket: string) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('maiqueue:reload:v1\n' + ticket));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(ticket: string, expiresAt: number, value: unknown) {
  const plain = encoder.encode(JSON.stringify(value));
  if (!ticket || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt || plain.length > limit) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:encoder.encode(String(expiresAt))},
    await checkpointKey(ticket), plain);
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
}
export async function unseal(ticket: string, expiresAt: number, data: string) {
  if (!ticket || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt || typeof data !== 'string' || data.length > 66000) return;
  try {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({name:'AES-GCM', iv:bytes.slice(0, 12), additionalData:encoder.encode(String(expiresAt))},
      await checkpointKey(ticket), bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch { return; }
}

// One entry per tab. Never keep a ticket, user-entered fields, or a game page.
const slot = 'maiqueue:reload:v1';
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
export function discardCheckpoint() {
  clearTimeout(expiryTimer);
  try { sessionStorage.removeItem(slot); } catch { /* Storage is optional. */ }
}
export function storeCheckpoint(ciphertext: string, expiresAt: number) {
  discardCheckpoint();
  const ttl = expiresAt - Date.now();
  if (!Number.isSafeInteger(expiresAt) || ttl <= 0 || !ciphertext || ciphertext.length > 66000) return;
  try {
    sessionStorage.setItem(slot, ciphertext);
    expiryTimer = setTimeout(discardCheckpoint, ttl);
  } catch { /* Storage is optional. */ }
}
export function takeCheckpoint() {
  try {
    // A new navigation (including a new tab with a copy of sessionStorage)
    // must always start fresh. A retry within this page has not consumed it.
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav?.type === 'reload') return sessionStorage.getItem(slot) || undefined;
  } catch { /* Fall back to a fresh sign-in. */ }
  finally { discardCheckpoint(); }
}
