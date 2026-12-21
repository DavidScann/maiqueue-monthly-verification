import { ProofFieldError, diagnostic } from '../../plugins/src/diagnostics';
import type { Game } from './policy';

// Only this bounded current-rating block is disclosed, never the whole profile.
export function ratingFragment(html: string, game: Game): string {
  const name = game === 'maimai' ? 'rating_block' : 'player_rating_num_block';
  const matches = [...html.matchAll(new RegExp(`<div\\s+class="${name}">`, 'g'))];
  if (matches.length !== 1) throw new ProofFieldError(diagnostic('', 'rating', matches.length ? 'multiple' : 'missing'), 'Current rating could not be read unambiguously.');
  const start = matches[0].index!;
  let depth = 0;
  for (const tag of html.slice(start, start + 4096).matchAll(/<\/?div\b[^>]*>/g)) {
    depth += tag[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, start + tag.index! + tag[0].length);
  }
  throw new ProofFieldError(diagnostic('', 'rating', 'invalid'), 'Current rating block is incomplete.');
}
export function readRating(html: string, game: Game): string {
  const block = ratingFragment(html, game);
  if (game === 'maimai') {
    const value = block.replace(/^<div\s+class="rating_block">\s*/, '').replace(/\s*<\/div>$/, '');
    if (!/^\d{1,5}$/.test(value)) throw new ProofFieldError(diagnostic('', 'rating', 'invalid'), 'Current maimai rating is unavailable.');
    return value;
  }
  const images = [...block.matchAll(/<img\b[^>]*>/g)];
  const digits = images.map(([tag]) => {
    const match = /\bsrc="https:\/\/chunithm-net-eng\.com\/mobile\/images\/rating\/rating_[a-z]+_(0[0-9]|comma)\.png"/.exec(tag);
    if (!match) throw new ProofFieldError(diagnostic('', 'rating', 'invalid'), 'Current CHUNITHM rating is unavailable.');
    return match[1] === 'comma' ? '.' : String(Number(match[1]));
  }).join('');
  const residue = block.replace(/<\/?div\b[^>]*>|<img\b[^>]*>|\s+/g, '');
  if (residue || !/^\d{1,2}\.\d{2}$/.test(digits)) throw new ProofFieldError(diagnostic('', 'rating', 'invalid'), 'Current CHUNITHM rating is unavailable.');
  return digits;
}
export function requireTier(rating: string, game: Game, tier: string, expertContinuation = false) {
  const pattern = game === 'maimai' ? /^\d{1,5}$/ : /^\d{1,2}\.\d{2}$/;
  if (!pattern.test(rating)) throw Error('Current rating is unavailable.');
  if (tier === 'MASTER') return; // Open entry, including after version rating resets.
  if (tier !== 'EXPERT') throw Error('Unsupported challenge tier.');
  const aboveExpert = game === 'maimai' ? Number(rating) >= 15200 : Number(rating.replace('.', '')) >= 1600;
  if (aboveExpert && !expertContinuation) throw Error(`Your current rating is ${rating}. EXPERT requires a lower rating for your first accepted score. MASTER is open to everyone.`);
}
export const literalRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
