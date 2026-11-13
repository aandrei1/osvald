/**
 * Automatic fixes for letters OCR gets wrong in Romanian text.
 *
 * Applied to the extracted text before parsing, so speaker labels and
 * character names come out right as well as the dialogue. They are certain
 * rewrites, not guesses: none of these forms is correct Romanian.
 *
 *   ǎ, ā  →  ă     the breve is read as a caron or a macron
 *   ş, ţ  →  ș, ț  cedilla (the old Turkish-derived code points) → comma below
 *
 * The comma-below letters are the ones Romanian uses (ISO 8859-16, Unicode
 * Romanian block); the cedilla forms linger from legacy fonts. Other languages
 * use those characters legitimately (Turkish `ş`, Latvian `ā`), which is why
 * the caller applies this only to Romanian scripts.
 */

const REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ['ǎ', 'ă'],
  ['Ǎ', 'Ă'],
  ['ā', 'ă'],
  ['Ā', 'Ă'],
  ['ş', 'ș'],
  ['Ş', 'Ș'],
  ['ţ', 'ț'],
  ['Ţ', 'Ț'],
]);

const PATTERN = new RegExp(`[${[...REPLACEMENTS.keys()].join('')}]`, 'gu');

export interface DiacriticsFix {
  text: string;
  /** Letters rewritten, for the job log. */
  corrections: number;
}

/**
 * Rewrites the wrong forms. Composes first, so a base letter followed by a
 * separate combining caron, macron or cedilla (`a` + U+030C) is seen as the
 * single letter it stands for.
 */
export function fixRomanianDiacritics(text: string): DiacriticsFix {
  let corrections = 0;

  const fixed = text.normalize('NFC').replace(PATTERN, (letter) => {
    corrections += 1;
    return REPLACEMENTS.get(letter) ?? letter;
  });

  return { text: fixed, corrections };
}

/** Whether the configured OCR language is Romanian (`ro`, `ron`, `ro-RO`…). */
export function isRomanian(language: string): boolean {
  return /^(ro|ron|rum)(?:[-_]|$)/i.test(language.trim());
}
