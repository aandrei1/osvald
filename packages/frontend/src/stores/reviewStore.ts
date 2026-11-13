import {
  isReviewStage,
  type Character,
  type Gender,
  type Line,
  type TtsVoice,
} from '@osvald/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import {
  countRevised,
  countStale,
  countSuspects,
  NO_FILTER,
  REVIEW_PAGE_SIZE,
  reviewGroups,
  takeRows,
  type ReviewFilter,
} from '@/lib/review';
import { api, toErrorMessage } from '@/services/api';
import { getSpeechService, speechTagFor } from '@/services/speech';
import { detectScriptLanguage } from '@/services/voice-casting';
import { useScriptStore } from '@/stores/scriptStore';

/**
 * The review screen: the editor reads the extracted lines, corrects text and
 * confirms each role's gender and voice.
 *
 * The data lives in `scriptStore`; this store holds what is particular to the
 * screen (the filters, the line being edited, the voice list) and routes every
 * change through the server, which is the one that decides whether it is
 * allowed (editor only, and only while the script is in review or ready).
 */

/** A sentence to hear a voice with when the role has no line of its own. */
const SAMPLE_TEXT = {
  ro: 'Bună ziua! Așa vorbesc eu în repetiții.',
  en: 'Hello! This is how I will sound in rehearsals.',
} as const;

/** Longest stretch of a role's own line used as a preview. */
const SAMPLE_MAX_LENGTH = 160;

export const useReviewStore = defineStore('review', () => {
  const scriptStore = useScriptStore();

  const filter = ref<ReviewFilter>({ ...NO_FILTER });
  const visibleLimit = ref(REVIEW_PAGE_SIZE);

  const editingLineId = ref<string | null>(null);
  const draft = ref('');
  const isSaving = ref(false);

  /** Voices of the speech server, which is what a casting can name. */
  const serverVoices = ref<TtsVoice[]>([]);
  const isLoadingVoices = ref(false);
  const voiceError = ref<string | null>(null);
  const previewingCharacterId = ref<string | null>(null);

  const error = ref<string | null>(null);

  const script = computed(() => scriptStore.currentScript);
  const scenes = computed(() => script.value?.scenes ?? []);
  const characters = computed<Character[]>(() => script.value?.characters ?? []);

  /** Editing is open only while the script is in review or ready. */
  const isEditable = computed(() => script.value !== null && isReviewStage(script.value.stage));

  const groups = computed(() => reviewGroups(scenes.value, filter.value));
  const page = computed(() => takeRows(groups.value, visibleLimit.value));
  const matchingCount = computed(() =>
    groups.value.reduce((total, group) => total + group.rows.length, 0),
  );

  const suspectCount = computed(() => countSuspects(scenes.value));
  const revisedCount = computed(() => countRevised(scenes.value));
  const staleCount = computed(() => countStale(scenes.value));

  const scriptLanguage = computed(() => detectScriptLanguage(scenes.value));

  function setFilter(changes: Partial<ReviewFilter>): void {
    filter.value = { ...filter.value, ...changes };
    visibleLimit.value = REVIEW_PAGE_SIZE;
  }

  function showMore(): void {
    visibleLimit.value += REVIEW_PAGE_SIZE;
  }

  /** Starts on a clean screen for the script that was just opened. */
  function reset(): void {
    getSpeechService().cancel();
    filter.value = { ...NO_FILTER };
    visibleLimit.value = REVIEW_PAGE_SIZE;
    editingLineId.value = null;
    draft.value = '';
    previewingCharacterId.value = null;
    error.value = null;
  }

  /* ---------------------------------------------------------------------- */
  /* Text                                                                   */
  /* ---------------------------------------------------------------------- */

  function startEditing(line: Line): void {
    if (!isEditable.value) {
      return;
    }
    editingLineId.value = line.id;
    draft.value = line.text;
  }

  function cancelEditing(): void {
    editingLineId.value = null;
    draft.value = '';
  }

  /** Saves the draft of the line being edited. Nothing is sent when it did not change. */
  async function saveEditing(): Promise<void> {
    const lineId = editingLineId.value;
    if (lineId === null) {
      return;
    }

    const text = draft.value.trim();
    const current = scenes.value.flatMap((scene) => scene.lines).find((line) => line.id === lineId);

    if (text.length === 0) {
      error.value = 'A line cannot be empty.';
      return;
    }

    if (current !== undefined && current.text === text) {
      cancelEditing();
      return;
    }

    isSaving.value = true;
    error.value = null;

    try {
      if (await scriptStore.reviseLine(lineId, text)) {
        cancelEditing();
      } else {
        error.value = scriptStore.error;
      }
    } finally {
      isSaving.value = false;
    }
  }

  /** Puts back the text as extracted. */
  async function restoreOriginal(line: Line): Promise<void> {
    if (line.originalText === null) {
      return;
    }

    error.value = null;

    if (await scriptStore.reviseLine(line.id, line.originalText)) {
      if (editingLineId.value === line.id) {
        cancelEditing();
      }
    } else {
      error.value = scriptStore.error;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Cast                                                                   */
  /* ---------------------------------------------------------------------- */

  async function loadVoices(): Promise<void> {
    isLoadingVoices.value = true;
    voiceError.value = null;

    try {
      serverVoices.value = (await api.listTtsVoices()).voices;
    } catch (caught) {
      serverVoices.value = [];
      voiceError.value = toErrorMessage(caught);
    } finally {
      isLoadingVoices.value = false;
    }
  }

  /**
   * Voices to offer for a role: the script's language only, those of the
   * role's gender first. The editor may still cast against the gender.
   */
  function voicesFor(character: Character): TtsVoice[] {
    const inLanguage = serverVoices.value.filter(
      (voice) => voice.language === scriptLanguage.value,
    );
    const matching = inLanguage.filter(
      (voice) => character.gender === 'unknown' || voice.gender === character.gender,
    );

    return [...matching, ...inLanguage.filter((voice) => !matching.includes(voice))];
  }

  async function setGender(characterId: string, gender: Gender): Promise<void> {
    error.value = null;

    if (!(await scriptStore.setCharacterGender(characterId, gender))) {
      error.value = scriptStore.error;
    }
  }

  async function castVoice(characterId: string, voiceId: string | null): Promise<void> {
    error.value = null;

    if (!(await scriptStore.castVoice(characterId, voiceId))) {
      error.value = scriptStore.error;
    }
  }

  /** What a role's preview says: its first line, cut short, or a stock sentence. */
  function sampleFor(characterId: string): string {
    const first = scenes.value
      .flatMap((scene) => scene.lines)
      .find((line) => line.characterId === characterId && line.type === 'dialogue');

    return first === undefined
      ? SAMPLE_TEXT[scriptLanguage.value]
      : first.text.slice(0, SAMPLE_MAX_LENGTH);
  }

  /** Plays `voiceId` on the role's own first line. Playing again, or another role, stops it. */
  async function previewVoice(characterId: string, voiceId: string): Promise<void> {
    const speech = getSpeechService();
    speech.cancel();

    if (previewingCharacterId.value === characterId) {
      previewingCharacterId.value = null;
      return;
    }

    previewingCharacterId.value = characterId;

    try {
      await speech.speak({
        text: sampleFor(characterId),
        voiceId,
        lang: speechTagFor(scriptLanguage.value),
      });
    } catch (caught) {
      voiceError.value = toErrorMessage(caught);
    } finally {
      if (previewingCharacterId.value === characterId) {
        previewingCharacterId.value = null;
      }
    }
  }

  return {
    filter,
    editingLineId,
    draft,
    isSaving,
    serverVoices,
    isLoadingVoices,
    voiceError,
    previewingCharacterId,
    error,
    script,
    characters,
    isEditable,
    page,
    matchingCount,
    suspectCount,
    revisedCount,
    staleCount,
    setFilter,
    showMore,
    reset,
    startEditing,
    cancelEditing,
    saveEditing,
    restoreOriginal,
    loadVoices,
    voicesFor,
    setGender,
    castVoice,
    previewVoice,
  };
});
