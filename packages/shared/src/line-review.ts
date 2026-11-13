import type { Line } from './line.js';

/**
 * Hints for the review screen: which lines an editor should look at first.
 *
 * OCR and the parser rarely fail loudly. They leave a stray `|`, a digit where
 * a letter was, a word broken into single letters, or a speaker the parser
 * could not match to a character. Each hint is cheap to compute from the line
 * itself, so both sides derive it from the same function instead of storing it.
 */

export const LINE_SUSPICIONS = [
  'unassigned_speaker',
  'no_letters',
  'stray_symbols',
  'digit_in_word',
  'spaced_letters',
  'mid_word_capital',
  'legacy_diacritics',
] as const;
export type LineSuspicion = (typeof LINE_SUSPICIONS)[number];

/** How a hint reads in the review filters. */
export const LINE_SUSPICION_LABELS: Record<LineSuspicion, string> = {
  unassigned_speaker: 'speaker not matched to a character',
  no_letters: 'no letters',
  stray_symbols: 'stray symbols',
  digit_in_word: 'digit inside a word',
  spaced_letters: 'word split into letters',
  mid_word_capital: 'capital inside a word',
  legacy_diacritics: 'cedilla or caron diacritics',
};

/** Anything that is not a letter, digit, space or ordinary punctuation. */
const STRAY_SYMBOL = /[^\p{L}\p{M}\p{N}\s.,;:!?'’"“”„«»()[\]\-–—…/%&*]/u;
/** `t0ată`: a digit with a letter on both sides. */
const DIGIT_IN_WORD = /\p{L}\d+\p{L}/u;
/** `m ă r e`: four or more single letters in a row. */
const SPACED_LETTERS = /(?:^|\s)\p{L}(?:\s\p{L}){3,}(?=\s|$)/u;
/** `tAtă`: a capital right after a lowercase letter. */
const MID_WORD_CAPITAL = /\p{Ll}\p{Lu}/u;
/** Forms OCR produces for Romanian letters; `fixRomanianDiacritics` rewrites them. */
const LEGACY_DIACRITICS = /[ǎǍāĀşŞţŢ]/u;

/** The parts of a line the hints depend on. */
export type ReviewableLine = Pick<Line, 'type' | 'text' | 'characterId' | 'originalText'>;

/**
 * Why `line` deserves a second look, in a stable order. Empty for a line that
 * looks fine. A line the editor already revised is no longer judged by its
 * text: they have read it. A missing character stays flagged until they fix it.
 */
export function suspicionsOf(line: ReviewableLine): LineSuspicion[] {
  const found: LineSuspicion[] = [];

  if (line.type === 'dialogue' && line.characterId === null) {
    found.push('unassigned_speaker');
  }

  if (line.originalText !== null) {
    return found;
  }

  if (!/\p{L}/u.test(line.text)) {
    found.push('no_letters');
  }
  if (STRAY_SYMBOL.test(line.text)) {
    found.push('stray_symbols');
  }
  if (DIGIT_IN_WORD.test(line.text)) {
    found.push('digit_in_word');
  }
  if (SPACED_LETTERS.test(line.text)) {
    found.push('spaced_letters');
  }
  if (MID_WORD_CAPITAL.test(line.text)) {
    found.push('mid_word_capital');
  }
  if (LEGACY_DIACRITICS.test(line.text)) {
    found.push('legacy_diacritics');
  }

  return found;
}

export function isSuspect(line: ReviewableLine): boolean {
  return suspicionsOf(line).length > 0;
}
