import {
  detectLanguage,
  detectLanguageOfLines,
  isMeteredVoice,
  type Character,
  type Line,
  type SceneWithLines,
  type SupportedLanguage,
} from '@osvald/shared';

import { assignVoices, pickVoiceForLanguage, speechTagFor, type SpeechVoice } from './speech';

/**
 * Language and voice casting for a rehearsal.
 *
 * Everything here is a pure function over the open script and the engine's
 * voice list: the store keeps the refs, this module decides who speaks with
 * what. That split is what makes the rules testable without a Pinia instance or
 * a speech engine.
 */

/**
 * Lines sampled to decide the script's language.
 *
 * A few dozen are plenty — detection is a sum of stopword hits, and reading a
 * full-length play on every change would be wasted work.
 */
export const LANGUAGE_SAMPLE_LINES = 80;

/** Language of the whole script, from a bounded sample of its lines. */
export function detectScriptLanguage(scenes: readonly SceneWithLines[]): SupportedLanguage {
  const sample: string[] = [];

  for (const scene of scenes) {
    for (const line of scene.lines) {
      sample.push(line.text);
      if (sample.length >= LANGUAGE_SAMPLE_LINES) {
        return detectLanguageOfLines(sample);
      }
    }
  }

  return detectLanguageOfLines(sample);
}

/**
 * Language of one line, falling back to the script's.
 *
 * Per line rather than per script because mixed scripts are normal — an English
 * song inside a Romanian play, a quoted foreign phrase — and a line read by the
 * wrong engine is unintelligible even when the rest is fine.
 */
export function languageOf(line: Line, scriptLanguage: SupportedLanguage): SupportedLanguage {
  return detectLanguage(line.text, scriptLanguage);
}

export interface VoicingContext {
  /** Language the script is being rehearsed in. */
  scriptLanguage: SupportedLanguage;
  /** The script the lines belong to, to point at their stored audio. */
  scriptId: string;
  /** The offline voices, which speak any line; Azure voices only play stored audio. */
  voices: SpeechVoice[];
  /** The voice chosen for each character, when there is one. */
  voiceByCharacterId: Record<string, string>;
  /** The offline voice that reads an Azure-voiced role's lines that have no stored audio. */
  offlineVoiceByCharacterId: Record<string, string>;
}

/** Where the stored audio of a line is served from. */
export interface StoredAudioRef {
  scriptId: string;
  lineId: string;
}

export interface LineVoicing {
  voiceId: string | null;
  lang: string;
  /** Set when the line plays stored Azure audio instead of being synthesised. */
  stored: StoredAudioRef | null;
  /**
   * True when the role has an Azure voice but this line has no up-to-date audio
   * for it, so an offline voice reads it. The rehearsal shows this, because the
   * line then sounds different from its generated neighbours.
   */
  isOfflineFallback: boolean;
}

/** The voice, BCP-47 tag and audio source to speak `line` with. */
export function voiceForLine(line: Line, context: VoicingContext): LineVoicing {
  const lineLanguage = languageOf(line, context.scriptLanguage);
  const lang = speechTagFor(lineLanguage);
  const assigned =
    line.characterId === null ? undefined : context.voiceByCharacterId[line.characterId];

  // The character's voice only applies while the line is in the language it was
  // chosen for; otherwise fall back to any voice for the line's language.
  if (lineLanguage !== context.scriptLanguage || assigned === undefined) {
    return {
      voiceId: pickVoiceForLanguage(context.voices, lineLanguage)?.id ?? null,
      lang,
      stored: null,
      isOfflineFallback: false,
    };
  }

  if (!isMeteredVoice(assigned)) {
    return { voiceId: assigned, lang, stored: null, isOfflineFallback: false };
  }

  // An Azure voice only exists as stored audio. A line without up-to-date audio
  // (not generated yet, stale, or the run paused) is read offline instead.
  if (line.audioState === 'up_to_date') {
    return {
      voiceId: assigned,
      lang,
      stored: { scriptId: context.scriptId, lineId: line.id },
      isOfflineFallback: false,
    };
  }

  const offline =
    line.characterId === null ? undefined : context.offlineVoiceByCharacterId[line.characterId];

  return {
    voiceId: offline ?? pickVoiceForLanguage(context.voices, lineLanguage)?.id ?? null,
    lang,
    stored: null,
    isOfflineFallback: true,
  };
}

/**
 * The offline voice for each role cast with an Azure voice, for its lines that
 * have no audio yet. Chosen by gender like any other casting, from the offline
 * voices only, so the fallback never lands on a voice that cannot speak live.
 */
export function offlineVoicesForAzureRoles(
  characters: readonly Character[],
  voices: SpeechVoice[],
  language: SupportedLanguage,
  voiceByCharacterId: Record<string, string>,
): Record<string, string> {
  const azureRoles = characters.filter((character) => {
    const voiceId = voiceByCharacterId[character.id];
    return voiceId !== undefined && isMeteredVoice(voiceId);
  });

  const offlineChoices = Object.fromEntries(
    Object.entries(voiceByCharacterId).filter(([, voiceId]) => !isMeteredVoice(voiceId)),
  );

  return assignVoices(azureRoles, voices, language, offlineChoices);
}

/**
 * Voices for characters that have none yet.
 *
 * Returns only the new assignments, so the caller can merge them without
 * dropping a voice the actor chose by hand.
 */
export function assignVoicesForNewCharacters(
  characters: readonly Character[],
  voices: SpeechVoice[],
  language: SupportedLanguage,
  voiceByCharacterId: Record<string, string>,
): Record<string, string> {
  const unassigned = characters.filter(
    (character) => voiceByCharacterId[character.id] === undefined,
  );

  return unassigned.length === 0
    ? {}
    : assignVoices(unassigned, voices, language, voiceByCharacterId);
}

/**
 * The voices the editor cast on the server, for the roles whose voice this
 * device's engine also offers.
 *
 * A device that fell back to its own engine does not list the server's voice
 * ids, so nothing is returned and the roles are cast locally as before.
 */
export function voicesCastByEditor(
  characters: readonly Character[],
  voices: readonly SpeechVoice[],
): Record<string, string> {
  const available = new Set(voices.map((voice) => voice.id));
  const cast: Record<string, string> = {};

  for (const character of characters) {
    if (character.voiceId !== null && available.has(character.voiceId)) {
      cast[character.id] = character.voiceId;
    }
  }

  return cast;
}
