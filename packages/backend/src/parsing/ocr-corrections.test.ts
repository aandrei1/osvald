import { describe, expect, it } from 'vitest';

import { fixRomanianDiacritics, isRomanian } from './ocr-corrections.js';

describe('fixRomanianDiacritics', () => {
  it('turns caron and macron into the breve', () => {
    expect(fixRomanianDiacritics('tatǎ, mamā, ǍNA, ĀNA').text).toBe('tată, mamă, ĂNA, ĂNA');
  });

  it('turns cedilla into comma below, in both cases', () => {
    expect(fixRomanianDiacritics('şi ţine, ŞI ŢINE').text).toBe('și ține, ȘI ȚINE');
  });

  it('composes a base letter and its separate combining mark first', () => {
    const decomposed =
      'mama' + String.fromCharCode(0x304) + ' s' + String.fromCharCode(0x327) + 'i';

    expect(fixRomanianDiacritics(decomposed).text).toBe('mamă și');
  });

  it('counts what it rewrote and leaves correct text untouched', () => {
    expect(fixRomanianDiacritics('şi ţine').corrections).toBe(2);

    const clean = 'Așa e, țăran încăpățânat — în sfârșit!';
    expect(fixRomanianDiacritics(clean)).toEqual({ text: clean, corrections: 0 });
  });
});

describe('isRomanian', () => {
  it.each(['ro', 'RO', 'ron', 'ro-RO', 'ro_RO'])('accepts %s', (language) => {
    expect(isRomanian(language)).toBe(true);
  });

  it.each(['en', 'tr', 'rom', 'rus'])('rejects %s', (language) => {
    expect(isRomanian(language)).toBe(false);
  });
});
