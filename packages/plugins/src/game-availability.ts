/** Availability is a UX check only; it can never make a proof eligible. */
export interface GamePage { url: string; status: number; html: string }
export const GAME_UNAVAILABLE_NAME = 'GameSiteUnavailable';
export function unavailable(message = 'SEGA could not be reached. It may be under maintenance or temporarily unavailable. Please try again later.'): Error {
  const error = new Error(message);
  error.name = GAME_UNAVAILABLE_NAME;
  return error;
}
// Error.name survives Comlink's Error serialization between the proof worker and UI.
export function isUnavailable(error: unknown): boolean {
  return error instanceof Error && error.name === GAME_UNAVAILABLE_NAME;
}
export function requireAvailable(page: GamePage): void {
  const markup = page.html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const headings = [...markup.matchAll(/<(title|h1|h2)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
    .map(match => ({tag: match[1].toLowerCase(), text: match[2].replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ').trim()}));
  const normalContent = /\b(?:id="sidForm"|class="(?:rating_block|player_rating_num_block|play_musicdata_title|playlog_achievement_txt)\b)/.test(markup);
  let path = '';
  try { path = new URL(page.url).pathname; } catch { /* URL policy is checked separately. */ }
  const maintenance = /\/(?:maintenance|maint)(?:[/.]|$)/i.test(path)
    || headings.some(({tag, text}) => (tag !== 'h2' || !normalContent) && /^(?:(?:scheduled|system|server)\s+)?maintenance(?:\s+(?:in progress|notice|information))?[.!\s]*$|^(?:(?:currently|temporarily)\s+)?(?:under|down for)\s+(?:scheduled\s+)?maintenance[.!\s]*$|メンテナンス(?:中|のお知らせ|について|情報)/i.test(text));
  if (maintenance) throw unavailable('SEGA is under maintenance. Score verification is temporarily unavailable. Please try again after maintenance.');
  if (page.status !== 200) throw unavailable(`The game site is temporarily unavailable (HTTP ${page.status}). Please try again later.`);
}
