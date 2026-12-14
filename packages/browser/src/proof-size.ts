import type { Game } from './policy';

// Each permitted byte costs preprocessing. This client submits one bodyless
// GET. Account for every header and allow room for HTTP / TLS record padding.
// Use buckets to avoid sending the exact serialized length in registration.
function requestBytes(url: string, headers: Record<string, string>) {
  const lines = ['GET ' + url + ' HTTP/1.1', ...Object.entries(headers).map(([k, v]) => k + ': ' + v)];
  return new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n').byteLength;
}

export function proofRequestBudget(url: string, headers: Record<string, string>, game?: Game) {
  const length = requestBytes(url, headers);
  if (length > 8192) throw Error('Game request is too large to verify.');
  // CHUNITHM uses a compact, bodyless request. The largest measured GET
  // was 480 bytes. Keep headroom and round up if the friend list grows.
  const padding = game === 'chunithm' ? 32 : 64;
  return Math.min(8192, Math.max(512, Math.ceil((length + padding) / 256) * 256));
}

export const MOBILE_AGENT = 'Mozilla/5.0 (Android; Mobile)';

// Registration covers the original GET so older peers need no retry. The
// shorter headers can also bring a 768-byte registration down to 384 or 512.
export function proofRequestPlan(
  url: string, headers: Record<string, string>, game: Game, limit: number, compact: boolean,
) {
  if (compact && game === 'maimai' && (limit === 512 || limit === 768)) {
    const short: Record<string, string> = { ...headers, 'User-Agent': MOBILE_AGENT };
    delete short.Accept;
    const padded = requestBytes(url, short) + 64;
    if (padded <= 384) return { headers: short, maxSentData: 384 };
    if (padded <= 512 && limit > 512) return { headers: short, maxSentData: 512 };
  }
  return { headers, maxSentData: limit };
}
