// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { maimaiChartRanges } from '../../plugins/src/maimai-chart';
import { eligiblePlay, findBestPlay } from '../../plugins/src/auto-record';

const challenge = {
  game: 'maimai' as const, song: 'Calamity Fortune', difficulty: 'MASTER', chartType: 'STD',
  startsAt: '2026-12-01T00:00:00+07:00', endsAt: '2027-01-01T00:00:00+07:00',
};
const now = Date.parse('2026-12-13T07:50:00Z');
const img = 'https://maimaidx-eng.com/maimai-mobile/img/';
const detail = {
  url: 'https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1', status: 200,
  html: `<div class="playlog_top_container p_r">
    <img src="${img}diff_master.png" class="playlog_diff v_b">
    <span class="v_b">TRACK 01</span><span class="v_b">2026/12/13 16:45</span></div>
    <div class="playlog_master_container">
    <img class="playlog_music_kind_icon" src="${img}music_standard.png">
    <div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break"><div><div>14</div></div>Calamity Fortune</div>
    <div class="playlog_achievement_txt t_r">99<span class="f_20">.7376%</span></div>
    <div class="playlog_score_block"><img src="${img}playlog/deluxscore.png"><div class="white p_r_5 f_15 f_r">2,458 / 2,781</div></div></div>
    <aside><img src="${img}diff_expert.png"><img src="${img}music_dx.png" class="playlog_recommend_music_kind_icon"></aside>`,
};

it('selects and reopens Calamity Fortune MASTER STD with additional icons on the page', async () => {
  const fetchDetail = vi.fn(async () => detail);
  const page = { status: 200, url: 'https://maimaidx-eng.com/maimai-mobile/record/',
    html: '<article>2026/12/13 16:45 Calamity Fortune<form action="/maimai-mobile/record/playlogDetail/"><input name="idx" value="1"></form></article>' };
  const events: string[] = [];
  const best = await findBestPlay({ challenge, now, page, fetchDetail, onEvent: e => events.push(e.reason || e.kind) });
  expect(events).toEqual(['checking', 'eligible', 'restoring', 'selected']);
  expect(best).toMatchObject({ raw: 997376, dxScore: 2458, checked: 1 });
  // The winner was the last play opened, so SEGA is not asked for it again.
  expect(fetchDetail).toHaveBeenCalledTimes(1);
});

it('rejects a matching secondary chart or a conflict in the header', () => {
  const reject = vi.fn();
  const result = eligiblePlay(detail, challenge, now, reject);
  expect(reject.mock.calls).toEqual([]);
  expect(result?.summary).toContain('Calamity Fortune · MASTER · STD');
  for (const html of [
    detail.html.replace('diff_master', 'diff_remaster').replace('diff_expert', 'diff_master'),
    detail.html.replace('music_standard', 'music_dx').replace('music_dx.png" class="playlog_recommend', 'music_standard.png" class="playlog_recommend'),
    detail.html.replace('diff_master.png', 'unknown.png').replace('diff_expert', 'diff_master'),
    detail.html.replace('TRACK 01', `<img class="playlog_diff" src="${img}diff_expert.png">`),
    detail.html.replace('playlog_master_container', 'playlog_expert_container'),
    detail.html.replace('https://maimaidx-eng.com/', 'https://other.example/'),
  ]) expect(eligiblePlay({ ...detail, html }, challenge, now)).toBeNull();
});

it('discloses only the primary source fields, even with duplicate icons, non-ASCII text and cache keys', () => {
  const encode = (html: string) => new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n音楽🌟' + html);
  const recv = encode(detail.html + `<img src="${img}diff_master.png"><img src="${img}music_standard.png">`);
  const disclosed = (bytes: Uint8Array) => maimaiChartRanges(bytes).map(({start, end}) => new TextDecoder().decode(bytes.slice(start, end)));
  expect(disclosed(recv)).toEqual([`src="${img}diff_master.png"`, `src="${img}music_standard.png"`]);
  const query = detail.html.replace('diff_master.png', 'diff_master.png?v=123').replace('music_standard.png', 'music_standard.png?ver=456');
  expect(eligiblePlay({...detail, html: query}, challenge, now)?.raw).toBe(997376);
  expect(disclosed(encode(query))).toEqual([`src="${img}diff_master.png`, `src="${img}music_standard.png`]);
  expect(() => disclosed(encode(detail.html.replace('diff_master.png', 'diff_master.png.old')))).toThrow();
  expect(() => disclosed(encode(detail.html.replace('TRACK 01', `<img src="${img}diff_advanced.png">`)))).toThrow();
});

it('keeps the original single-icon layout working and rejects unscoped conflicting icons', () => {
  const simple = detail.html.replaceAll(/class="playlog_(?:top_container p_r|master_container|diff v_b|music_kind_icon)"/g, '');
  expect(eligiblePlay({ ...detail, html: simple }, challenge, now)).toBeNull();
  expect(eligiblePlay({ ...detail, html: simple.split('<aside>')[0] }, challenge, now)?.raw).toBe(997376);
  const otherPlayer = `<div class="playlog_expert_container"><img class="playlog_diff" src="${img}diff_expert.png"></div>`;
  expect(eligiblePlay({ ...detail, html: otherPlayer + detail.html }, challenge, now)?.raw).toBe(997376);
});
