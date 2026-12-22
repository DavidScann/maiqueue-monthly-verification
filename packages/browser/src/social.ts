import { AUTH_HOST } from './policy';

// SEGA sends the provider back to its own callback page, which this page can't
// read. The player pastes that address here, and the worker redeems its one-time
// code inside the SEGA session that started the sign-in. Provider passwords
// never reach the verifier.
export const PROVIDERS = {
  twitter: { label: 'X / Twitter', hosts: ['api.twitter.com', 'api.x.com'], params: ['oauth_token', 'oauth_verifier'] },
  facebook: { label: 'Facebook', hosts: ['facebook.com', 'www.facebook.com', 'm.facebook.com'], params: ['code'] },
  line: { label: 'LINE', hosts: ['access.line.me'], params: ['code', 'state'] },
} as const;
export type Provider = keyof typeof PROVIDERS;
export const isProvider = (value: unknown): value is Provider =>
  typeof value === 'string' && Object.hasOwn(PROVIDERS, value);
export const signinUrl = (provider: Provider) => `https://${AUTH_HOST}/common_auth/${provider}/signin`;

/** Accept only the provider's own sign-in page as the link the player opens. */
export function authorizeUrl(provider: Provider, location: string): string {
  let u: URL;
  try { u = new URL(location); } catch { throw Error('SEGA returned an unexpected sign-in link. (code SNS-LINK)'); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password ||
      !(PROVIDERS[provider].hosts as readonly string[]).includes(u.hostname))
    throw Error('SEGA returned an unexpected sign-in link. (code SNS-LINK)');
  return u.href;
}

/** Rebuild SEGA's callback from the pasted address, keeping only known fields. */
export function callbackUrl(provider: Provider, pasted: string, authorize: string): string {
  const { label, params } = PROVIDERS[provider];
  const wrong = () => Error(`That isn’t the address SEGA opened after ${label}. Copy the whole address from the last page and paste it here. (code SNS-PASTE)`);
  const text = pasted.trim();
  if (!text || text.length > 8192) throw wrong();
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text); } catch { throw wrong(); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hostname !== AUTH_HOST ||
      u.pathname !== `/common_auth/${provider}/success`) throw wrong();
  if (u.searchParams.has('error') || u.searchParams.has('denied'))
    throw Error(`${label} sign-in was cancelled. Open the sign-in page and try again. (code SNS-CANCELLED)`);
  const query = new URLSearchParams();
  for (const name of params) {
    const values = u.searchParams.getAll(name);
    if (values.length !== 1 || !values[0]) throw wrong();
    query.set(name, values[0]);
  }
  // X and LINE echo a value from the sign-in link. Catch an address left over
  // from an earlier attempt before it uses up this session.
  const started = new URL(authorize).searchParams;
  for (const name of ['oauth_token', 'state'])
    if (query.has(name) && started.has(name) && query.get(name) !== started.get(name))
      throw Error('That address is from an earlier sign-in. Open the sign-in page again and paste the new address. (code SNS-STALE)');
  return `https://${AUTH_HOST}${u.pathname}?${query}`;
}
