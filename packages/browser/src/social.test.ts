import { describe, expect, it } from 'vitest';
import { authorizeUrl, callbackUrl } from './social';
const cb = 'https://lng-tgk-aime-gw.am-all.net/common_auth/';
const auth = {
  twitter: 'https://api.twitter.com/oauth/authenticate?oauth_token=tok',
  facebook: 'https://facebook.com/dialog/oauth?client_id=1&scope=public_profile',
  line: 'https://access.line.me/dialog/oauth/weblogin?response_type=code&state=st',
};
describe('social sign-in addresses', () => {
  it('opens only the provider that was asked for', () => {
    for (const p of ['twitter', 'facebook', 'line'] as const) expect(authorizeUrl(p, auth[p])).toBe(auth[p]);
    for (const bad of [auth.facebook, 'http://access.line.me/x', 'https://access.line.me.evil.test/', 'https://a@access.line.me/',
      'https://access.line.me:444/', 'javascript:alert(1)', '/relative'])
      expect(() => authorizeUrl('line', bad)).toThrow('SNS-LINK');
  });
  it('keeps only the known callback fields', () => {
    expect(callbackUrl('facebook', `  ${cb}facebook/success?code=a%2Bb&extra=1#_=_\n`, auth.facebook)).toBe(cb + 'facebook/success?code=a%2Bb');
    expect(callbackUrl('line', (cb + 'line/success?code=c&state=st').slice(8), auth.line)).toBe(cb + 'line/success?code=c&state=st');
    expect(callbackUrl('twitter', cb + 'twitter/success?oauth_token=tok&oauth_verifier=v', auth.twitter)).toBe(cb + 'twitter/success?oauth_token=tok&oauth_verifier=v');
  });
  it('rejects other pages, other providers and incomplete addresses', () => {
    for (const bad of ['', 'hello', 'x'.repeat(9000), cb + 'line/success?code=c&state=st', cb + 'facebook/success', cb + 'facebook/success?code=',
      cb + 'facebook/success?code=a&code=b', cb + 'facebook/signin?code=a', 'https://evil.test/common_auth/facebook/success?code=a',
      cb.replace('https', 'http') + 'facebook/success?code=a', 'https://maimaidx-eng.com/maimai-mobile/home/'])
      expect(() => callbackUrl('facebook', bad, auth.facebook), bad).toThrow('SNS-PASTE');
  });
  it('recognises cancelled and leftover sign-ins', () => {
    expect(() => callbackUrl('facebook', cb + 'facebook/success?error=access_denied', auth.facebook)).toThrow('SNS-CANCELLED');
    expect(() => callbackUrl('twitter', cb + 'twitter/success?denied=tok', auth.twitter)).toThrow('SNS-CANCELLED');
    expect(() => callbackUrl('twitter', cb + 'twitter/success?oauth_token=old&oauth_verifier=v', auth.twitter)).toThrow('SNS-STALE');
    expect(() => callbackUrl('line', cb + 'line/success?code=c&state=old', auth.line)).toThrow('SNS-STALE');
  });
});
