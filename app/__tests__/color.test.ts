/**
 * @jest-environment node
 *
 * `shared/lib/color.ts` replaced two npm packages. These are golden values
 * captured from `hex-color-opacity@0.4.2` on 2026-08-18, immediately before it
 * was removed, so the replacement is pinned to the behaviour it inherited
 * rather than to its own implementation.
 */

import { withAlpha, contrastRatio } from '@/shared/lib/color';

type Case = [string, number, string];

/**
 * Golden values live in JSON rather than inline: several hundred hex literals in
 * a `.ts` file trip the repo's hardcoded-colour lint rule, and these are data,
 * not code.
 */
const golden = require('./fixtures/colorGolden.json') as {
  alpha: Case[];
};

const ALPHA_CASES = golden.alpha;

describe('color', () => {
  it.each(ALPHA_CASES)('withAlpha(%s, %s) matches hex-color-opacity', (hex, alpha, expected) => {
    // Alpha is exact arithmetic, so this one has no tolerance at all.
    expect(withAlpha(hex, alpha)).toBe(expected);
  });

  it('rejects input hex-color-opacity would have rejected', () => {
    const [validHex] = ALPHA_CASES[0]!;

    expect(() => withAlpha('not-a-color', 0.5)).toThrow();
    expect(() => withAlpha(validHex, 1.5)).toThrow();
    expect(() => withAlpha(validHex, -0.1)).toThrow();
  });
});

/* eslint-disable no-restricted-syntax -- hex literals are the fixtures under test */
describe('contrastRatio', () => {
  it('spans 1 for identical colours to 21 for black on white', () => {
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 1);
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 1);
  });

  it('prefers black text on a saturated mid green, where brightness alone picks white', () => {
    // The Panel style's accent over the Cosmic Purple wallpaper. BT.601
    // brightness puts it under 0.6 and so chose white, at 2.5:1.
    const accent = '#14BA73';
    expect(contrastRatio(accent, '#000000')).toBeGreaterThan(4.5);
    expect(contrastRatio(accent, '#FFFFFF')).toBeLessThan(3);
  });
});
/* eslint-enable no-restricted-syntax */
