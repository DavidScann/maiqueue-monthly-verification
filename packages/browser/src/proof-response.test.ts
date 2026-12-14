import { describe, expect, it } from 'vitest';
import { maimaiChartRanges } from '../../plugins/src/maimai-chart';
import { proofResponse } from '../../plugins/src/proof-response';
import { bindingPlan, type Game } from './policy';
import { preflightRecord, proofFields } from './proof-fields';
import type { ProofRole } from './proof-progress';

const encode = (s: string) => new TextEncoder().encode(s);
const sent = encode('GET https://example.org/ HTTP/1.1\r\nCookie: userId=hidden\r\n\r\n');
const status = 'HTTP/1.1 200 OK\r\n';
const img = 'https://maimaidx-eng.com/maimai-mobile/img/';
const diff = 'src="' + img + 'diff_master.png';
const kind = 'src="' + img + 'music_standard.png"';
const maiScore = '<div class="playlog_achievement_txt t_r">99<span class="f_20">.7376%</span></div>';
const chuniScore = '<div class="play_musicdata_score_text">1,005,700</div>';
const maiFields = [
  '<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break"><div><div>14</div></div>音楽🌟</div>',
  maiScore,
  '<span class="v_b">2026/12/13 16:45</span>',
  '<img src="' + img + 'playlog/deluxscore.png"><div class="white p_r_5 f_15 f_r">2,458 / 2,781</div>',
];
const chuniFields = [
  '<div class="play_musicdata_title">音楽🌟</div>',
  'src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png"',
  chuniScore,
  '<div class="box01 w420"><div class="box_inner01">2026/12/13 16:45</div>',
];
const fixtures: [Game, ProofRole, string[]][] = [
  ['maimai', 'account', ['<div class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">123456789</div>']],
  ['chunithm', 'account', ['Your Friend Code 1234567890123']],
  ['maimai', 'rating', ['<div class="rating_block">15234</div>']],
  ['chunithm', 'rating', ['<div class="player_rating_num_block">' +
    ['01', '05', 'comma', '02', '04'].map(d => '<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_' + d + '.png">').join('') + '</div>']],
  ['maimai', 'record', [diff, kind, ...maiFields]],
  ['chunithm', 'record', chuniFields],
];
function body(fields: string[]) {
  return '\uFEFF私🌷' + fields.map(f => f === diff ? '<img ' + diff + '?cache=PRIVATE">'
    : f.startsWith('src=') ? '<img ' + f + '>' : f).join('PRIVATE🎵') + '末';
}

// Construct the expected wire-level visibility independently of the parser.
function response(html: string, chunkSize: number, decoy = '') {
  const data = encode(html);
  const framing = chunkSize ? 'Transfer-Encoding:\tChunked ' : 'Content-Length: ' + data.length;
  const bytes: number[] = [], publicOffsets: number[] = [];
  function frame(text: string) {
    for (const b of encode(text)) publicOffsets.push(bytes.push(b) - 1);
  }
  frame(status + 'Set-Cookie: ');
  bytes.push(...encode('PRIVATE' + decoy));
  frame('\r\nsEt-CoOkIe:');
  bytes.push(...encode('PRIVATE'));
  frame('\r\n' + framing + '\r\n\r\n');
  for (let i = 0; i < data.length; i += chunkSize || data.length) {
    const chunk = data.slice(i, i + (chunkSize || data.length));
    if (chunkSize) frame(chunk.length.toString(16).toUpperCase() + '\r\n');
    bytes.push(...chunk);
    if (chunkSize) frame('\r\n');
  }
  if (chunkSize) frame('0\r\n\r\n');
  return { recv: Uint8Array.from(bytes), publicOffsets };
}
function offsets(ranges: { start: number; end: number }[]) {
  return ranges.flatMap(({ start, end }) => Array.from({ length: end - start }, (_, i) => start + i));
}
function disclosed(recv: Uint8Array, positions: number[]) {
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(positions, i => recv[i]));
}

describe('HTTP proof ranges', () => {
  it.each(fixtures)('reveals exactly the selected %s %s bytes even in one-byte chunks', (game, role, fields) => {
    const html = body(fields);
    for (const size of [0, 1, 7, 31]) {
      const { recv, publicOffsets } = response(html, size, fields.at(-1));
      const page = proofResponse(recv);
      expect(page.html).toBe(html);
      expect(offsets(bindingPlan(sent, page).reveal.recv)).toEqual(publicOffsets);
      const selected = offsets(proofFields(page, game, role));
      expect(disclosed(recv, selected)).toBe(fields.join(''));
      const all = [...publicOffsets, ...selected];
      expect(new Set(all).size).toBe(all.length);
      if (role === 'record' && game === 'maimai')
        expect(disclosed(recv, offsets(maimaiChartRanges(recv)))).toBe(diff + kind);
    }
  });

  it.each(fixtures)('rejects duplicate %s %s fields even when both copies are split', (game, role, fields) => {
    const { recv } = response(body(fields) + fields.at(-1), 3);
    expect(() => proofFields(recv, game, role)).toThrow(/unique|unambiguously/);
  });

  it('checks Calamity Fortune MASTER Standard before upload and across split score fields', () => {
    const title = maiFields[0].replace('<div><div>14</div></div>音楽🌟', 'Calamity Fortune');
    const plain = '<div class="playlog_achievement_txt">99.7376%</div>';
    for (const score of [plain, maiScore.replace('>99', '> 99 ')]) {
      const fields = [diff, kind, title, score, maiFields[2].replace('>2026', '> 2026'),
        maiFields[3].replace('<img src', '<img class="score_icon" src').replace('>2,458', '> 2,458')];
      const html = body(fields);
      preflightRecord(html, 'maimai');
      for (const size of [0, 1, 7, 31]) {
        const { recv } = response(html, size);
        expect(disclosed(recv, offsets(proofFields(recv, 'maimai', 'record')))).toBe(fields.join(''));
      }
      expect(() => preflightRecord(html + maiScore, 'maimai')).toThrow('unique achievement');
      expect(() => preflightRecord(html.replace(fields[5], ''), 'maimai')).toThrow('unique DX score');
    }
  });

  it('accepts one New Record badge and only the adjacent authenticated DX score', () => {
    const badge = '<img src="' + img + 'playlog/newrecord.png" class="f_r p_r_5">';
    const title = maiFields[0].replace('音楽🌟', 'Calamity Fortune');
    const dx = maiFields[3].replace('<div', badge + '\n<div');
    const fields = [diff, kind, title, maiScore, maiFields[2], dx];
    const html = body(fields);
    preflightRecord(html, 'maimai');
    for (const size of [0, 1, 7, 31]) {
      const { recv } = response(html, size);
      expect(disclosed(recv, offsets(proofFields(recv, 'maimai', 'record')))).toBe(fields.join(''));
    }
    for (const bad of [html + dx, html.replace(badge, badge.repeat(2)), html.replace('newrecord.png', 'other.png'),
      html.replace(badge, '<div>private</div>'), html.replace(badge, badge.replace('class=', 'data-secret='))])
      expect(() => preflightRecord(bad, 'maimai')).toThrow('unique DX score');
  });

  it('rejects malformed UTF-8 in the joined body', () => {
    const { recv } = response(body(chuniFields), 1);
    recv[recv.indexOf(0xf0)] = 0xff;
    expect(() => proofFields(recv, 'chunithm', 'record')).toThrow();
  });

  it('rejects malformed, ambiguous or incomplete framing before disclosure', () => {
    const header = 'Transfer-Encoding: chunked\r\n';
    const good = '1\r\na\r\n0\r\n\r\n';
    for (const bad of [
      header + 'Content-Length: 1\r\n\r\n' + good,
      header + header + '\r\n' + good,
      'Content-Length: 1\r\nContent-Length: 1\r\n\r\na',
      'Content-Length: 1\r\n\r\n音', 'Content-Length: 2\r\n\r\na', '\r\nno-length',
      'Transfer-Encoding: gzip\r\n\r\na', 'Transfer-Encoding : chunked\r\n\r\n' + good,
      'Set-Cookie: hidden\nX: hidden\r\n' + header + '\r\n' + good,
      ...['1;ext=x\r\na\r\n0\r\n\r\n', '2\r\na\r\n0\r\n\r\n', '1\r\na\r\n',
        '0\r\nX: x\r\n\r\n', good + status, 'FFFFFFFFFFFFFFFF\r\n'].map(s => header + '\r\n' + s),
    ]) {
      const recv = encode(status + bad);
      expect(() => bindingPlan(sent, recv)).toThrow();
      expect(() => proofFields(recv, 'maimai', 'account')).toThrow();
    }
  });
});
