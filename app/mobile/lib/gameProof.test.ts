import { describe, expect, it } from 'vitest';
import { validateGameProof } from '../../../packages/plugins/src/game-proof';

const url = 'https://chunithm-net-eng.com/mobile/record/playlogDetail/';
const score = '<div class="play_musicdata_score_text">1,007,235</div>';
const pattern = '<div class="play_musicdata_score_text">[0-9,]+</div>';
const valid = () => ({
  verification: { sessionId: 'test-receipt', serverName: 'chunithm-net-eng.com' },
  results: [
    { type: 'SENT', part: 'START_LINE', value: `GET ${url} HTTP/1.1\r\n` },
    { type: 'RECV', part: 'START_LINE', value: 'HTTP/1.1 200 OK\r\n' },
    { type: 'RECV', part: 'ALL', value: score },
  ],
});

describe('game proof acceptance', () => {
  it('accepts confirmed matching requests with every required field', () => {
    expect(() => validateGameProof(valid(), url, [pattern])).not.toThrow();
  });
  it('rejects a local success status without verifier confirmation', () => {
    expect(() =>
      validateGameProof({ response: { status: 200 }, results: valid().results }, url, [pattern]),
    ).toThrow();
  });
  it('rejects a proof from another server or record', () => {
    const wrongHost = valid();
    wrongHost.verification.serverName = 'example.com';
    expect(() => validateGameProof(wrongHost, url, [pattern])).toThrow();
    expect(() => validateGameProof(valid(), `${url}?idx=another`, [pattern])).toThrow();
  });
  it('rejects redirects and missing fields even with other verified fields', () => {
    const redirect = valid();
    redirect.results[1].value = 'HTTP/1.1 302 Found\r\n';
    expect(() => validateGameProof(redirect, url, [pattern])).toThrow();
    expect(() =>
      validateGameProof(valid(), url, [pattern, '<div class="play_musicdata_title">']),
    ).toThrow();
  });
  it('does not accept a requested field disclosed in the request', () => {
    const reflected = valid();
    reflected.results[2].type = 'SENT';
    expect(() => validateGameProof(reflected, url, [pattern])).toThrow();
  });
});
