import { describe, expect, it } from 'vitest';
import { MOBILE_AGENT, proofRequestBudget, proofRequestPlan } from './proof-size';
import { canonicalCookies, GAMES } from './policy';

describe('browser proof preprocessing', () => {
  it('only shortens eligible maimai GETs and preserves every binding header', () => {
    const { host, account, home } = GAMES.maimai;
    const headers = {
      Host: host, Cookie: 'userId=' + 'u'.repeat(16), 'User-Agent': 'X'.repeat(134), Accept: 'text/html',
      'Accept-Encoding': 'identity', Connection: 'close', 'X-Saltqueue-Session': '0'.repeat(36),
    };
    const { Accept, ...rest } = headers;
    for (const path of [account, home + 'home/', home + 'record/playlogDetail/?idx=123456789']) {
      const url = 'https://' + host + path;
      const limit = proofRequestBudget(url, headers, 'maimai');
      expect(limit).toBe(512);
      expect(proofRequestPlan(url, headers, 'maimai', limit, true)).toEqual({
        headers: { ...rest, 'User-Agent': MOBILE_AGENT }, maxSentData: 384,
      });
      expect(proofRequestPlan(url, headers, 'maimai', limit, false)).toEqual({ headers, maxSentData: limit });
      expect(proofRequestPlan(url, headers, 'maimai', 1024, true)).toEqual({ headers, maxSentData: 1024 });
      expect(proofRequestPlan(url, headers, 'chunithm', limit, true)).toEqual({ headers, maxSentData: limit });
      expect(headers.Accept).toBe('text/html');
    }
  });

  it.each([[36, 384], [40, 384], [41, 512], [168, 512], [169, 768]])(
    'uses the negotiated mobile GET when a %i-byte user ID initially needs 768 bytes', (n, expected) => {
      const url = 'https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=123456789';
      const headers = { Host: GAMES.maimai.host, 'User-Agent': 'X'.repeat(144), Accept: 'text/html',
        Cookie: 'userId=' + 'x'.repeat(n), 'Accept-Encoding': 'identity', Connection: 'close',
        'X-Saltqueue-Session': '0'.repeat(36) };
      const limit = proofRequestBudget(url, headers, 'maimai');
      expect(limit).toBe(768);
      const plan = proofRequestPlan(url, headers, 'maimai', limit, true);
      expect(plan.maxSentData).toBe(expected);
      expect(plan.headers.Cookie).toBe(headers.Cookie);
      expect(plan.headers['User-Agent']).toBe(expected === 768 ? headers['User-Agent'] : MOBILE_AGENT);
      expect(proofRequestPlan(url, headers, 'maimai', limit, false)).toEqual({ headers, maxSentData: 768 });
    });

  it('leaves 64 bytes free at the 384-byte boundary, counting encoded bytes', () => {
    const url = 'https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=123456789';
    const headers = { Host: GAMES.maimai.host, 'User-Agent': MOBILE_AGENT, Cookie: 'userId=' + 'x'.repeat(40),
      'Accept-Encoding': 'identity', Connection: 'close', 'X-Saltqueue-Session': '0'.repeat(36) };
    const plan = (suffix: string) => proofRequestPlan(url, { ...headers, Cookie: headers.Cookie + suffix }, 'maimai', 512, true);
    expect(plan('').maxSentData).toBe(384);
    expect(plan('x').maxSentData).toBe(512);
    expect(plan('漢').maxSentData).toBe(512);
  });

  it.each([
    ['maimai', 1677, 2304], ['chunithm', 177, 768],
  ] as const)('keeps all three %s proofs in the smallest bucket with a friend list', (game, size, original) => {
    const { host, home, account } = GAMES[game];
    const jar = ['_t=' + 't'.repeat(32), 'userId=' + 'u'.repeat(16), 'friendCodeList=' + 'x'.repeat(size)].join('; ');
    const headers = {
      Host: host,
      Cookie: canonicalCookies(jar, game),
      ...(game === 'chunithm' ? { 'User-Agent': 'Mozilla/5.0 (Android; Mobile)' }
        : { 'User-Agent': 'X'.repeat(134), Accept: 'text/html' }),
      'Accept-Encoding': 'identity',
      Connection: 'close',
      'X-Saltqueue-Session': '0'.repeat(36),
    };
    const record = home + 'record/playlogDetail/' + (game === 'maimai' ? '?idx=123456789' : '');
    for (const path of [account, home + 'home/', record]) {
      const url = 'https://' + host + path;
      expect(proofRequestBudget(url, { ...headers, Cookie: jar, 'User-Agent': 'X'.repeat(134), Accept: 'text/html' })).toBe(original);
      expect(proofRequestBudget(url, headers, game)).toBe(512);
      expect(proofRequestBudget(url, { ...headers, Cookie: headers.Cookie + 'z'.repeat(256) }, game)).toBe(768);
    }
  });
  it('covers every GET including headers, without reserving the maximum for small requests', () => {
    for (const game of Object.values(GAMES)) {
      for (const path of [game.account, game.home + 'home/', game.home + 'record/playlogDetail/?idx=123456789']) {
        const url = 'https://' + game.host + path;
        for (const size of [32, 128, 512, 1024, 4089]) {
          const headers = { Host: game.host, Cookie: 'userId=' + 'x'.repeat(size), 'User-Agent': 'X'.repeat(134),
            Accept: 'text/html', 'Accept-Encoding': 'identity', Connection: 'close', 'X-Saltqueue-Session': '0'.repeat(36) };
          const bytes = new TextEncoder().encode('GET ' + url + ' HTTP/1.1\r\n' + Object.entries(headers).map(([k,v]) => k + ': ' + v + '\r\n').join('') + '\r\n').length;
          const budget = proofRequestBudget(url, headers);
          expect(budget).toBeGreaterThanOrEqual(bytes + 64);
          expect(budget % 256).toBe(0);
          expect(budget).toBeLessThan(8192);
          if (size <= 512) expect(budget).toBeLessThanOrEqual(1024);
        }
      }
    }
  });
  it('counts encoded bytes, caps padding and rejects oversize requests before registration', () => {
    expect(proofRequestBudget('https://example.test/', {})).toBe(512);
    expect(proofRequestBudget('a'.repeat(8150), {})).toBe(8192);
    expect(() => proofRequestBudget('漢'.repeat(3000), {})).toThrow('too large');
  });
});
