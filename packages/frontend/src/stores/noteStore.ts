import type { LineNote, LineNoteKind } from '@osvald/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { contentFrom, draftFrom, type LineNoteDraft } from '@/lib/line-note';
import { api, toErrorMessage } from '@/services/api';

/**
 * The signed-in actor's personal notes on the script being rehearsed.
 *
 * A note is saved whole, so editing opens only once the notes have loaded:
 * otherwise an empty form would silently replace a note that is on the server.
 */
export const useNoteStore = defineStore('notes', () => {
  const scriptId = ref<string | null>(null);
  const notesByLineId = ref<Record<string, LineNote>>({});
  const isLoaded = ref(false);
  const loadError = ref<string | null>(null);

  const editingLineId = ref<string | null>(null);
  const draft = ref<LineNoteDraft>(draftFrom(null));
  const isSaving = ref(false);
  const saveError = ref<string | null>(null);

  const isEditing = computed(() => editingLineId.value !== null);

  /** Changes with every load and reset, so a late answer for an earlier one is dropped. */
  let session = 0;

  function noteFor(lineId: string): LineNote | null {
    return notesByLineId.value[lineId] ?? null;
  }

  /** Forgets everything, so no note outlives the page or the signed-in user. */
  function reset(): void {
    session += 1;
    scriptId.value = null;
    notesByLineId.value = {};
    isLoaded.value = false;
    loadError.value = null;
    isSaving.value = false;
    closeEditor();
  }

  async function load(id: string): Promise<void> {
    reset();
    const current = session;
    scriptId.value = id;

    try {
      const { items } = await api.listLineNotes(id);
      if (current === session) {
        notesByLineId.value = Object.fromEntries(items.map((note) => [note.lineId, note]));
        isLoaded.value = true;
      }
    } catch (caught) {
      if (current === session) {
        loadError.value = toErrorMessage(caught);
      }
    }
  }

  function closeEditor(): void {
    editingLineId.value = null;
    draft.value = draftFrom(null);
    saveError.value = null;
  }

  function startEditing(lineId: string): void {
    if (!isLoaded.value || isSaving.value) {
      return;
    }
    saveError.value = null;
    draft.value = draftFrom(noteFor(lineId));
    editingLineId.value = lineId;
  }

  function setDraft(kind: LineNoteKind, text: string): void {
    draft.value = { ...draft.value, [kind]: text };
  }

  function cancelEditing(): void {
    if (!isSaving.value) {
      closeEditor();
    }
  }

  /** Saves the draft; an empty one deletes the note. On failure the draft stays open. */
  async function saveEditing(): Promise<void> {
    const id = scriptId.value;
    const lineId = editingLineId.value;
    if (id === null || lineId === null || isSaving.value) {
      return;
    }

    const current = session;
    isSaving.value = true;
    saveError.value = null;

    try {
      const { note } = await api.saveLineNote(id, lineId, contentFrom(draft.value));
      if (current !== session) {
        return;
      }

      const { [lineId]: _previous, ...others } = notesByLineId.value;
      notesByLineId.value = note === null ? others : { ...others, [lineId]: note };
      closeEditor();
    } catch (caught) {
      if (current === session) {
        saveError.value = toErrorMessage(caught);
      }
    } finally {
      if (current === session) {
        isSaving.value = false;
      }
    }
  }

  return {
    isLoaded,
    loadError,
    editingLineId,
    isEditing,
    draft,
    isSaving,
    saveError,
    noteFor,
    reset,
    load,
    startEditing,
    setDraft,
    cancelEditing,
    saveEditing,
  };
});
