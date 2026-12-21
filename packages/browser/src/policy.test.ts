import { describe, it, expect } from 'vitest';
import { allowedUrl, canonicalCookies, bindingPlan, bootstrapRedirect } from './policy';
const encoder = new TextEncoder();
function request() {
  return encoder.encode(
    'GET https://maimaidx-eng.com/maimai-mobile/friend/userFriendCode/ HTTP/1.1\r\nHost: maimaidx-eng.com\r\nCookie: _t=privateToken; userId=privateAccount\r\nConnection: close\r\n\r\n',
  );
}
describe('browser privacy boundary', () => {
  it('allows only the selected game and its HTTPS login origin', () => {
    expect(allowedUrl('https://maimaidx-eng.com/maimai-mobile/', 'maimai').hostname).toBe(
      'maimaidx-eng.com',
    );
    expect(
      allowedUrl('https://lng-tgk-aime-gw.am-all.net/common_auth/login', 'maimai').protocol,
    ).toBe('https:');
    for (const value of [
      'https://chunithm-net-eng.com/mobile/',
      'http://maimaidx-eng.com/',
      'https://maimaidx-eng.com:444/',
      'https://user:pass@maimaidx-eng.com/',
      'https://maimaidx-eng.com.evil.test/',
      'https://127.0.0.1/',
    ])
      expect(() => allowedUrl(value, 'maimai')).toThrow();
  });
  it('accepts the literal game bootstrap while rejecting external destinations', () => {
    expect(
      bootstrapRedirect(
        `<script>setTimeout('redirect()',0);function redirect(){location.href='https://lng-tgk-aime-gw.am-all.net/common_auth/login?a=1&amp;b=2';}</script>`,
        'https://chunithm-net-eng.com/mobile/',
        'chunithm',
      ),
    ).toBe('https://lng-tgk-aime-gw.am-all.net/common_auth/login?a=1&b=2');
    expect(() =>
      bootstrapRedirect(
        `<script>location.href='https://evil.test/';</script>`,
        'https://chunithm-net-eng.com/mobile/',
        'chunithm',
      ),
    ).toThrow();
    expect(
      bootstrapRedirect(
        `<script>location.href=computeURL();</script>`,
        'https://chunithm-net-eng.com/mobile/',
        'chunithm',
      ),
    ).toBeNull();
  });
  it('retains the friend list only for CHUNITHM proof requests', () => {
    const cookies = 'userId=account; _t=token; friendCodeList=friends; extra=a=b';
    expect(canonicalCookies(cookies, 'maimai')).toBe('extra=a=b; userId=account');
    expect(canonicalCookies(cookies, 'chunithm')).toBe(
      'extra=a=b; friendCodeList=friends; userId=account',
    );
    expect(canonicalCookies('userId=account; friendCodeList=' + 'x'.repeat(1693), 'maimai')).toBe(
      'userId=account',
    );
  });
  it('rejects ambiguous or incomplete sessions before omitting any cookies', () => {
    for (const game of ['maimai', 'chunithm'] as const) {
      for (const value of [
        'userId=a; userId=b', 'foo=bar', 'userId=a\r\nInjected: evil',
        'userId=a; _t=x; _t=y', 'userId=a; friendCodeList=x; friendCodeList=y',
        'userId=a; friendCodeList=x\r\nInjected: evil', 'userId=a; extra=' + 'x'.repeat(4096),
      ]) expect(() => canonicalCookies(value, game)).toThrow();
    }
  });
  it('commits the complete cookie header while keeping response Set-Cookie private', () => {
    const sent = request(),
      recv = encoder.encode(
        'HTTP/1.1 200 OK\r\nContent-Length: 4\r\nSet-Cookie: secret=keepPrivate\r\n\r\ndata',
      );
    const plan = bindingPlan(sent, recv);
    const range = plan.commit.sent[0];
    expect(new TextDecoder().decode(sent.slice(range.start, range.end))).toBe(
      '_t=privateToken; userId=privateAccount',
    );
    const disclosed = plan.reveal.sent
      .map((r) => new TextDecoder().decode(sent.slice(r.start, r.end)))
      .join('');
    expect(disclosed).not.toContain('privateToken');
    expect(disclosed).not.toContain('privateAccount');
    const publicResponse = plan.reveal.recv
      .map((r) => new TextDecoder().decode(recv.slice(r.start, r.end)))
      .join('');
    expect(publicResponse).toContain('Content-Length: 4');
    expect(publicResponse).not.toContain('keepPrivate');
    expect(publicResponse).not.toContain('data');
  });
  it('reveals chunk framing and rejects extra responses and duplicate request cookies', () => {
    const plan = bindingPlan(
      request(),
      encoder.encode('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ndata\r\n0\r\n\r\n'),
    );
    expect(plan.reveal.recv.length).toBeGreaterThan(4);
    expect(() =>
      bindingPlan(
        request(),
        encoder.encode(
          'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nHTTP/1.1 200 OK\r\n\r\n',
        ),
      ),
    ).toThrow();
    expect(() =>
      bindingPlan(
        encoder.encode(
          new TextDecoder()
            .decode(request())
            .replace('Connection:', 'Cookie: override=bad\r\nConnection:'),
        ),
        encoder.encode('HTTP/1.1 200 OK\r\n\r\n'),
      ),
    ).toThrow();
  });
});
