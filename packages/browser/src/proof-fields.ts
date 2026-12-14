import { ProofFieldError, diagnostic, type DiagnosticField } from '../../plugins/src/diagnostics';
import { proofResponse, type ProofResponse } from '../../plugins/src/proof-response';
import { maimaiChartRanges } from '../../plugins/src/maimai-chart';
import type { Game } from './policy';
import type { ProofRole } from './proof-progress';
import { ratingFragment } from './rating';

// Only the fixed fields this client used from the generic WASM handler engine.
// Account, rating, and record are still independently checked by the verifier.
const account = {
  maimai: [/<div\s+class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">\s*\d{8,20}\s*<\/div>/gu],
  chunithm: [/Your Friend Code[^0-9]{0,200}\d{13}/gu],
};
const record = {
  maimai: [
    /<div\s+class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">(?:[^\x00]{0,500}?<\/div>\s*<\/div>)?\s*[^<>\x00]+<\/div>/gu,
    /<div\s+class="playlog_achievement_txt t_r">\s*\d{1,3}\s*<span\s+class="f_20">\s*\.\d{4}%\s*<\/span>\s*<\/div>|<div\s+class="playlog_achievement_txt(?: t_r)?">\s*\d{1,3}\.\d{4}%\s*<\/div>/gu,
    /<span\s+class="v_b">\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}\s*<\/span>/gu,
    /<img\s+(?:class="[\w -]+"\s+)?src="https:\/\/maimaidx-eng\.com\/maimai-mobile\/img\/playlog\/deluxscore\.png"[^<>]*>\s*(?:<img\s+src="https:\/\/maimaidx-eng\.com\/maimai-mobile\/img\/playlog\/newrecord\.png"(?:\s+class="[a-zA-Z0-9_ -]+")?\s*\/?>\s*)?<div\s+class="white p_r_5 f_15 f_r">\s*[0-9,]+\s*\/\s*[0-9,]+\s*<\/div>/gu,
  ],
  chunithm: [
    /<div\s+class="play_musicdata_title">[^<>]+<\/div>/gu,
    /src="https:\/\/chunithm-net-eng\.com\/mobile\/images\/musiclevel_(?:basic|advanced|expert|master|ultima)\.png"/gu,
    /<div\s+class="play_musicdata_score_text">[0-9,]+<\/div>/gu,
    /<div\s+class="box01 w420">\s*<div\s+class="box_inner01">\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}\s*<\/div>/gu,
  ],
};

// The restored detail page is already available before the first proof upload.
// Run the same checks on it, then always recheck the authenticated response.
export function preflightRecord(html: string, game: Game) {
  collectFields({ html, framing: [], ranges: () => [] }, game, 'record');
}

export function proofFields(recv: Uint8Array | ProofResponse, game: Game, role: ProofRole, combined = false) {
  const response = recv instanceof Uint8Array ? proofResponse(recv) : recv;
  const selected = collectFields(response, game, role);
  if (combined && role === 'record') {
    if (game !== 'maimai') throw Error('Unsupported combined record');
    selected.push(...collectFields(response, game, 'rating'));
  }
  return selected;
}

function collectFields(response: ProofResponse, game: Game, role: ProofRole) {
  const { html, ranges } = response;
  if (role === 'rating') {
    const value = ratingFragment(html, game);
    const start = html.indexOf(value);
    return ranges(start, start + value.length);
  }
  const patterns = role === 'account' ? account[game] : record[game];
  let selected: { start: number; end: number }[] = [];
  if (role === 'record' && game === 'maimai') {
    try { selected = maimaiChartRanges(response); }
    catch { throw new ProofFieldError(diagnostic(html, 'chart_metadata', 'invalid'),
      'Could not confirm the chart on the play detail page.'); }
  }
  const fields: readonly DiagnosticField[] = role === 'account' ? ['friend_code'] : game === 'maimai'
    ? ['song_title', 'achievement', 'play_time', 'dx_score']
    : ['song_title', 'difficulty', 'score', 'play_time'];
  for (const [index, pattern] of patterns.entries()) {
    const matches = html.matchAll(pattern);
    const first = matches.next().value;
    if (!first || !matches.next().done)
      throw new ProofFieldError(diagnostic(html, fields[index], first ? 'multiple' : 'missing'));
    selected.push(...ranges(first.index, first.index + first[0].length));
  }
  return selected;
}
