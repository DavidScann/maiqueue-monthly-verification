// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAutoRecordScript } from './autoRecordScript';
const challenge = {
  game: 'chunithm' as const,
  song: 'Test song',
  difficulty: 'MASTER',
  chartType: 'STD',
  startsAt: '2026-12-01T00:00:00+07:00',
  endsAt: '2027-01-01T00:00:00+07:00',
};
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as any).__maiQueueAutoScan;
});
describe('native automatic best-play bridge', () => {
  it('executes the bundled scanner and emits the highest eligible play without a click', async () => {
    const postMessage = vi.fn();
    (window as any).ReactNativeWebView = { postMessage };
    vi.stubGlobal('location', {
      hostname: 'chunithm-net-eng.com',
      pathname: '/mobile/record/playlog',
      href: 'https://chunithm-net-eng.com/mobile/record/playlog',
    });
    document.body.innerHTML = ['1', '2']
      .map(
        (id) =>
          `<article>2026/12/08 23:34 Test song<form method="POST" action="/mobile/record/playlog/sendPlaylogDetail/"><input name="idx" value="${id}"></form></article>`,
      )
      .join('');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, options) => {
        const id = new URLSearchParams(options.body).get('idx');
        return {
          url: `https://chunithm-net-eng.com/mobile/record/playlogDetail/?idx=${id}`,
          status: 200,
          text: async () =>
            `<div class="play_musicdata_title">Test song</div><img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png"><div class="play_musicdata_score_text">${id === '1' ? '1,000,000' : '1,007,235'}</div><div class="box01 w420"><div class="box_inner01">2026/12/08 23:34</div></div>`,
        };
      }),
    );
    const script = buildAutoRecordScript(challenge);
    expect(() => new Function(script)()).not.toThrow();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    expect(JSON.parse(postMessage.mock.calls[0][0])).toMatchObject({
      type: 'AUTO_BEST_RECORD',
      method: 'GET',
      url: 'https://chunithm-net-eng.com/mobile/record/playlogDetail/?idx=2',
    });
  });
  it('redirects a signed-in game page to recent plays and leaves the sign-in host alone', () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      hostname: 'chunithm-net-eng.com',
      pathname: '/mobile/home/',
      assign,
    });
    new Function(buildAutoRecordScript(challenge))();
    expect(assign).toHaveBeenCalledWith('https://chunithm-net-eng.com/mobile/record/playlog');
    assign.mockClear();
    vi.stubGlobal('location', {
      hostname: 'lng-tgk-aime-gw.am-all.net',
      pathname: '/common_auth/login/',
      assign,
    });
    new Function(buildAutoRecordScript(challenge))();
    expect(assign).not.toHaveBeenCalled();
  });
  it('reports the absence of eligible plays instead of leaving the player waiting', async () => {
    const postMessage = vi.fn();
    (window as any).ReactNativeWebView = { postMessage };
    vi.stubGlobal('location', {
      hostname: 'chunithm-net-eng.com',
      pathname: '/mobile/record/playlog',
      href: 'https://chunithm-net-eng.com/mobile/record/playlog',
    });
    document.body.innerHTML = '<p>No recent plays</p>';
    new Function(buildAutoRecordScript(challenge))();
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'AUTO_BEST_ERROR' })),
    );
  });
});
