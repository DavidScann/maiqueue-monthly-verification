import { proofResponse, type ProofResponse } from './proof-response';

// A detail page can show other players' charts and recommendations. Select the
// player's own icons independently of the requested difficulty and chart type.
// The worker has no DOM. Keep offsets into the original input for TLS disclosure.
type Icon = { value: string; start: number; end: number };

export function maimaiChart(html: string) {
  const difficulties: Icon[] = [], kinds: Icon[] = [];
  const header: Icon[] = [], markedDiff: Icon[] = [], markedKind: Icon[] = [];
  let depth = 0, top = 0, headers = 0;
  let containerDepth = 0, container = '', titleDifficulty = '';
  const mainKinds: Icon[] = [];
  const tags = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(?:div|img)\b[^<>]*>/gi;
  for (const match of html.matchAll(tags)) {
    const tag = match[0];
    if (match[1] || tag.startsWith('<!--')) continue;
    if (tag.startsWith('</')) {
      if (depth === top) top = 0;
      if (depth === containerDepth) { containerDepth = 0; container = ''; }
      depth = Math.max(0, depth - 1);
      continue;
    }
    const classes = /\sclass\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1].split(/\s+/) ?? [];
    if (/^<div\b/i.test(tag)) {
      depth++;
      if (classes.includes('playlog_top_container')) { headers++; top = depth; }
      for (const cls of classes) {
        const level = /^playlog_(basic|advanced|expert|master|remaster|utage)_container$/.exec(cls);
        if (level) { containerDepth = depth; container = level[1]; }
      }
      if (classes.includes('basic_block') && classes.includes('break') && classes.includes('m_t_17')) {
        titleDifficulty = container;
      }
      continue;
    }
    const src = /\ssrc="https:\/\/maimaidx-eng\.com\/maimai-mobile\/img\/(?:diff_(basic|advanced|expert|master|remaster)|music_(dx|standard))\.png(?:\?[^"<>\s]*)?"/.exec(tag);
    const diff = classes.includes('playlog_diff');
    const kind = classes.includes('playlog_music_kind_icon');
    if ((diff && !src?.[1]) || (kind && !src?.[2])) return {};
    if (!src) continue;
    const start = match.index! + src.index + 1;
    // Only the fixed game asset path is needed. Never disclose a query string.
    const end = start + src[0].split('?')[0].length - 1;
    const icon = { value: src[1] || src[2], start, end };
    if (src[1]) {
      if (top) header.push(icon);
      if (diff) markedDiff.push(icon);
      difficulties.push(icon);
    } else {
      if (kind) markedKind.push(icon);
      if (!classes.includes('playlog_recommend_music_kind_icon')) {
        kinds.push(icon);
        if (containerDepth) mainKinds.push(icon);
      }
    }
  }
  const unique = (icons: Icon[]) => icons.every(i => i.value === icons[0].value) ? icons[0] : undefined;
  const difficulty = unique(header.length ? header : markedDiff.length ? markedDiff : difficulties);
  if (headers > 1 || !difficulty || (titleDifficulty && titleDifficulty !== difficulty.value)) return {};
  // Without an icon in the header we need a matching play container or an explicitly marked icon.
  if (headers && !header.length && !titleDifficulty && !markedDiff.length) return {};
  return { difficulty, kind: unique(markedKind.length ? markedKind : mainKinds.length ? mainKinds : kinds) };
}

export function maimaiChartRanges(recv: Uint8Array | ProofResponse) {
  // The standalone chart helper also accepts close-delimited HTML fixtures.
  const { html, ranges } = recv instanceof Uint8Array ? proofResponse(recv, true) : recv;
  const { difficulty, kind } = maimaiChart(html);
  if (!difficulty || !kind) throw Error('Could not confirm the chart on the play detail page.');
  return [difficulty, kind].flatMap(({ start, end }) => ranges(start, end));
}
