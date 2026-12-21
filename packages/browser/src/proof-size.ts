import type { Game } from './policy';

// Each permitted byte costs preprocessing. This client submits one bodyless
// GET. Account for every header and allow room for HTTP / TLS record padding.
// Use buckets to avoid sending the exact serialized length in registration.
export function proofRequestBudget(url: string, headers: Record<string, string>, game?: Game) {
  const lines = ['GET ' + url + ' HTTP/1.1', ...Object.entries(headers).map(([k, v]) => k + ': ' + v)];
  const length = new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n').byteLength;
  if (length > 8192) throw Error('Game request is too large to verify.');
  // CHUNITHM uses a compact, bodyless request. The largest measured GET
  // was 480 bytes. Keep headroom and round up if the friend list grows.
  const padding = game === 'chunithm' ? 32 : 64;
  return Math.min(8192, Math.max(512, Math.ceil((length + padding) / 256) * 256));
}
