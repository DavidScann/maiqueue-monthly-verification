import { describe, expect, it } from 'vitest';
import type { Game } from './policy';
import { proofFields } from './proof-fields';
import type { ProofRole } from './proof-progress';

const utf8 = new TextEncoder();
function message(body: string, decoy = '') {
  const header = 'HTTP/1.1 200 OK\r\nSet-Cookie: test=' + decoy + '\r\nContent-Length: ' + utf8.encode(body).length + '\r\n\r\n';
  return utf8.encode(header + body);
}
const mai = 'https://maimaidx-eng.com/maimai-mobile/img/';
const chuni = 'https://chunithm-net-eng.com/mobile/images/';
const digit = (value: string) => '<img src="' + chuni + 'rating/rating_silver_' + value + '.png">';

// Put the same field in a response header to check that every byte range
// points into the body, even if the header contains a convincing match.
function check(game: Game, role: ProofRole, body: string, fields: string[]) {
  const content = 'プレイヤー🌟' + body + '<aside>private</aside>';
  const response = message(content, fields[0]);
  const ranges = proofFields(response, game, role);
  const selected = ranges.map(({ start, end }) => {
    expect(start).toBeGreaterThanOrEqual(response.length - utf8.encode(content).length);
    return new TextDecoder('utf-8', { fatal: true }).decode(response.subarray(start, end));
  });
  expect(selected.sort()).toEqual([...fields].sort());
}

describe('browser proof disclosure', () => {
  it.each([
    ['maimai', 'account', '<div class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">1234567890</div>'],
    ['chunithm', 'account', 'Your Friend Code： 1234567890123'],
    ['maimai', 'rating', '<div class="rating_block">15123</div>'],
    ['chunithm', 'rating', '<div class="player_rating_num_block">' + digit('01') + digit('05') +
      '<div class="player_rating_comma">' + digit('comma') + '</div>' + digit('09') + digit('08') + '</div>'],
  ] as const)('selects only the %s %s field', (game, role, field) => {
    check(game, role, '<div>private</div>' + field, [field]);
    for (const body of ['', field + field]) {
      expect(() => proofFields(message(body, field), game, role)).toThrow();
    }
  });

  it('selects the primary maimai chart, excludes cache keys and retains exact UTF-8 score ranges', () => {
    const diff = 'src="' + mai + 'diff_master.png';
    const kind = 'src="' + mai + 'music_standard.png"';
    const title = '<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break"><div><div>14</div></div>音楽🌟</div>';
    const score = '<div class="playlog_achievement_txt t_r">99<span class="f_20">.7376%</span></div>';
    const dx = '<img src="' + mai + 'playlog/deluxscore.png"><div class="white p_r_5 f_15 f_r">2,458 / 2,781</div>';
    const time = '<span class="v_b">2026/12/13 16:45</span>';
    const body = '<div class="playlog_top_container"><img ' + diff + '?v=123" class="playlog_diff">' + time + '</div>' +
      '<div class="playlog_master_container"><img class="playlog_music_kind_icon" ' + kind + '>' + title + score + dx + '</div>' +
      '<aside><img src="' + mai + 'diff_expert.png"><img src="' + mai + 'music_dx.png"></aside>';
    check('maimai', 'record', body, [title, diff, kind, score, dx, time]);
    for (const invalid of [body.replace(dx, ''), body + score, body.replace('master_container', 'expert_container')]) {
      expect(() => proofFields(message(invalid), 'maimai', 'record')).toThrow();
    }
  });

  it('selects the CHUNITHM title, level, score and play time without adjacent player data', () => {
    const title = '<div class="play_musicdata_title">テスト🎵</div>';
    const level = 'src="' + chuni + 'musiclevel_master.png"';
    const score = '<div class="play_musicdata_score_text">1,007,235</div>';
    const time = '<div class="box01 w420"><div class="box_inner01">2026/12/13 16:45</div>';
    const body = title + '<img ' + level + '>' + score + '<div>private</div>' + time + '</div>';
    check('chunithm', 'record', body, [title, level, score, time]);
    expect(() => proofFields(message(body + time), 'chunithm', 'record')).toThrow();
  });
});
