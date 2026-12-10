/** Validate the authenticated fields required by a game page. */
export function validateGameProof(proof: unknown, url: string, patterns: string[]): void {
  const data = proof as {
    verification?: { sessionId?: string; serverName?: string };
    results?: { type: string; part: string; value: string }[];
  };
  const host = /^https:\/\/([^/]+)\//.exec(url)?.[1];
  if (!host || !data.verification?.sessionId || data.verification.serverName !== host) {
    throw new Error('The verifier did not confirm the expected game server.');
  }
  const results = data.results ?? [];
  if (
    !results.some(
      (r) =>
        r.type === 'SENT' && r.part === 'START_LINE' && r.value.trim() === `GET ${url} HTTP/1.1`,
    )
  ) {
    throw new Error('The proof does not match the selected game request.');
  }
  if (
    !results.some(
      (r) =>
        r.type === 'RECV' && r.part === 'START_LINE' && /^HTTP\/1\.1 200(?:\s|$)/.test(r.value),
    )
  ) {
    throw new Error('The game did not return an authenticated page. Sign in again.');
  }
  const fields = results.filter((r) => r.type === 'RECV' && r.part === 'ALL');
  if (patterns.some((pattern) => !fields.some((r) => new RegExp(pattern).test(r.value)))) {
    throw new Error('A required game field is missing from the verified response.');
  }
}
