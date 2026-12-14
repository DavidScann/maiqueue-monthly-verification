import { expect, it } from 'vitest';
import { getDomain as publicDomain } from 'tldts';
import { getDomain } from './cookie-domain';
import { AUTH_HOST, GAMES } from './policy';

it('matches the full public suffix list for each allowed destination and every parent', () => {
  for (const host of [AUTH_HOST, ...Object.values(GAMES).map(game => game.host)]) {
    const labels = host.split('.');
    while (labels.length) {
      const name = labels.join('.');
      expect(getDomain(name)).toBe(publicDomain(name, {allowIcannDomains: true, allowPrivateDomains: true}));
      labels.shift();
    }
  }
  for (const unknown of ['example.org', 'x.maimaidx-eng.com', 'maimaidx-eng.com.example.org', '__proto__'])
    expect(getDomain(unknown)).toBeNull();
});
