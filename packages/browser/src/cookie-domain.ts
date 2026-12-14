import { AUTH_HOST, GAMES } from './policy';

// The browser TLS client only accepts these three hosts. These are the only
// registrable domains tough-cookie can use for them. Fail closed on all other
// suffixes, including .com or .net. Tests compare this list to the pinned PSL.
export function getDomain(domain: string) {
  switch (domain) {
    case AUTH_HOST:
    case 'am-all.net':
      return 'am-all.net';
    case GAMES.maimai.host:
    case GAMES.chunithm.host:
      return domain;
    default:
      return null;
  }
}
