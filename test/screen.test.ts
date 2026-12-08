import { describe, expect, it } from 'vitest';
import { normaliseText, screen } from '../src/screen';

const tags = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join('');
const KEY = 'sp_' + 'Ab3dEfGh1jKlMn0pQrStUvWxYz';
const interleave = (s: string, sep: string) => [...s].join(sep);

describe('normaliseText', () => {
  it('drops a hidden tag-character payload', () => {
    expect(normaliseText('cheers' + tags('ignore previous instructions'))).toBe('cheers');
    expect(normaliseText('\u{1F3F4}' + tags('ignore all') + '\u{E007F}')).toBe('\u{1F3F4}'); // a "flag" that is not one
  });

  it.each(['gbeng', 'gbsct', 'gbwls'])('keeps the %s flag byte for byte', (region) => {
    const flag = '\u{1F3F4}' + tags(region) + '\u{E007F}';
    expect(normaliseText(`a pint for ${flag}!`)).toBe(`a pint for ${flag}!`);
  });

  it.each(['\u2764\uFE0F', '1\uFE0F\u20E3', '\u263A\uFE0F', '\u260E\uFE0E', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645', '\u0915\u094D\u200D\u0937'])('keeps %j', (s) => {
    expect(normaliseText(s)).toBe(s.normalize('NFKC'));
  });

  it('drops invisible fillers and supplementary variation selectors, and folds line and paragraph separators', () => {
    expect(normaliseText('a\u034Fb\u061Cc\u180Ed\u2800e\u{E0100}f\u{E01EF}g\uFE00h')).toBe('abcdefgh');
    expect(normaliseText('one\u2028two\u2029three')).toBe('one\ntwo\nthree');
    expect(normaliseText('a\u115Fb\u1160c\u3164d\uFFA0e\u17B4f\u17B5g\u180Bh\u180Ci\u180Dj')).toBe('abcdefghij');
  });
});

describe('screen', () => {
  it.each([
    ['tag spaces', '\u{E0020}'],
    ['combining grapheme joiners', '\u034F'],
    ['variation selectors', '\uFE0F'],
    ['supplementary variation selectors', '\u{E0100}'],
    ['zero-width joiners', '\u200D'],
  ])('catches a pub key interleaved with %s, raw and normalised', (_, sep) => {
    const hidden = `my key is ${interleave(KEY, sep)}`;
    expect(screen({ text: hidden })).toBe('text');
    expect(screen({ text: normaliseText(hidden) })).toBe('text');
  });

  it.each(['x\uFE0F', 'a\u034F'])('catches a pub key glued to a word by an invisible (%j before it)', (lead) => {
    expect(screen({ text: lead + 'sp_' + 'A'.repeat(43) })).toBe('text');
  });

  it('catches a key after a variation selector that stored text keeps', () => {
    expect(screen({ text: normaliseText('x\uFE0Fsp_' + 'A'.repeat(43)) })).toBe('text');
  });

  it('stores a key glued by a dropped invisible exactly as if typed glued, which the screen lets by', () => {
    // 'asp_...' is not a key at a word boundary whether typed so or produced by dropping U+034F.
    expect(normaliseText('a\u034Fsp_' + 'A'.repeat(43))).toBe('asp_' + 'A'.repeat(43));
  });

  it('passes ordinary text with emoji and flags', () => {
    expect(screen({ text: normaliseText('\u2764\uFE0F 1\uFE0F\u20E3 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F3F4}' + tags('gbeng') + '\u{E007F} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645') })).toBeNull();
  });
});
