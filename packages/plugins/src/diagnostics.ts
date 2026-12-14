export type DiagnosticField = 'friend_code' | 'rating' | 'song_title' | 'difficulty' |
  'chart_metadata' | 'chart_type' | 'achievement' | 'play_time' | 'dx_score' | 'score' | 'record';
export type DiagnosticIssue = 'missing' | 'multiple' | 'invalid';
export type DiagnosticShape = 'none' | 'plain' | 'nested' | 'badge' | 'extra_image' | 'multiple_blocks' | 'other';
export type Diagnostic = { field: DiagnosticField; issue: DiagnosticIssue; shape: DiagnosticShape };
export type ReportDiagnostic = (stage: 'scan' | 'preflight' | 'proof', detail: Diagnostic) => void;

// Inspect only the failing field. Never send a snippet, attribute, count or value.
const markers: Partial<Record<DiagnosticField, RegExp>> = {
  song_title: /\b(?:play_musicdata_title|basic_block\b[^<>]{0,140}\bbreak)\b/i,
  difficulty: /\b(?:musiclevel_|diff_)\w+\.png/i,
  chart_metadata: /\bplaylog_top_container\b/i,
  chart_type: /\bmusic_(?:standard|dx)\.png/i,
  achievement: /\bplaylog_achievement_txt\b/i,
  play_time: /\bbox_inner01\b|\bv_b["'][^>]*>\s*\d{4}\//i,
  dx_score: /\bdeluxscore\.png/i,
  score: /\bplay_musicdata_score_text\b/i,
};
export function diagnostic(html: string, field: DiagnosticField, issue: DiagnosticIssue): Diagnostic {
  if (field === 'friend_code' || field === 'rating') return { field, issue, shape: 'none' };
  if (issue === 'multiple') return { field, issue, shape: 'multiple_blocks' };
  const marker = markers[field];
  const start = marker ? html.search(marker) : -1;
  if (start < 0) return { field, issue, shape: 'other' };
  // A recognizable block without a match hints at a different portal format.
  const snippet = html.slice(start, start + 768).split(/<\/div\s*>/i, 1)[0];
  const shape = /new[_-]?record|new[_-]?score/i.test(snippet) ? 'badge'
    : /<img\b/i.test(snippet) ? 'extra_image'
    : /<(?:span|div|strong|b|em|small|br)\b/i.test(snippet) ? 'nested' : 'plain';
  return { field, issue: issue === 'missing' ? 'invalid' : issue, shape };
}

export class ProofFieldError extends Error {
  constructor(readonly detail: Diagnostic, message?: string) {
    const name = detail.field === 'dx_score' ? 'DX score' : detail.field.replaceAll('_', ' ');
    super(message ?? 'Could not confirm a unique ' + name + ' for this play.');
    this.name = 'ProofFieldError';
  }
}
