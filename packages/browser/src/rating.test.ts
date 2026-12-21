import { describe, expect, it } from 'vitest';
import { readRating, requireTier, ratingFragment, literalRegex } from './rating';
const mai = (rating = '15199') => `<div class="rating_block">${rating}</div>`;
const chuni = (whole = '15', fraction = '99') => `<div class="player_rating_num_block">${[...whole].map(d => `<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_0${d}.png">`).join('')}<div class="player_rating_comma"><img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_comma.png"></div>${[...fraction].map(d => `<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_0${d}.png">`).join('')}</div>`;
describe('current rating eligibility', () => {
  it('reads current rating text and CHUNITHM digits without using peak rating', () => {
    expect(readRating(`<div class="player_rating_max">99.99</div>${chuni()}`, 'chunithm')).toBe('15.99');
    expect(readRating(mai(), 'maimai')).toBe('15199');
    expect(ratingFragment(`<div>unrelated</div>${chuni()}<div>private name</div>`, 'chunithm')).toBe(chuni());
    expect(new RegExp(literalRegex(chuni())).exec(chuni())?.[0]).toBe(chuni());
  });
  it('rejects missing, duplicate, malformed and unrelated fields', () => {
    for (const html of ['', mai() + mai(), mai('-1'), mai('15,199'), mai('15199').replace('</div>', ''), '<div class="finale_rating">16000</div>']) expect(() => readRating(html, 'maimai')).toThrow();
    for (const html of [chuni() + chuni(), chuni().replace('rating_silver_05', 'rating_silver_15'), chuni().replace('chunithm-net-eng.com', 'evil.test'), chuni().replace('rating_silver_comma', 'rating_silver_unknown')]) {
      expect(() => readRating(html, 'chunithm')).toThrow();
    }
  });
  it('opens MASTER at every rating and keeps the EXPERT ceiling and signed monthly exception', () => {
    for (const [game, low, high] of [['maimai', '15199', '15200'], ['chunithm', '15.99', '16.00']] as const) {
      expect(() => requireTier(low, game, 'EXPERT')).not.toThrow();
      expect(() => requireTier(high, game, 'MASTER')).not.toThrow();
      expect(() => requireTier(high, game, 'EXPERT')).toThrow('MASTER');
      expect(() => requireTier(high, game, 'EXPERT', true)).not.toThrow();
      expect(() => requireTier(low, game, 'MASTER')).not.toThrow();
      expect(() => requireTier(low, game, 'MASTER', true)).not.toThrow();
      expect(() => requireTier(game === 'maimai' ? '0' : '0.00', game, 'MASTER')).not.toThrow();
      expect(() => requireTier(low, game, 'UNKNOWN', true)).toThrow('Unsupported');
      for (const invalid of ['', '-1', 'NaN', '16.000']) expect(() => requireTier(invalid, game, 'MASTER')).toThrow('rating');
    }
  });
});
