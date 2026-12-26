import type { LineNote } from '@osvald/shared';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ listLineNotes: vi.fn(), saveLineNote: vi.fn() }));

vi.mock('@/services/api', () => ({
  api,
  toErrorMessage: (error: unknown) => (error instanceof Error ? error.message : 'Unexpected error'),
}));

import { useNoteStore } from './noteStore';

function note(lineId: string, intention: string): LineNote {
  return {
    lineId,
    intention,
    movement: null,
    emphasis: null,
    updatedAt: '2026-12-26T12:00:00.000Z',
  };
}

/** A promise settled by hand, to order answers in a test. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  setActivePinia(createPinia());
  api.listLineNotes.mockReset().mockResolvedValue({ items: [note('line-1', 'mă tem')] });
  api.saveLineNote.mockReset();
});

describe('load', () => {
  it('keeps the notes by line', async () => {
    const store = useNoteStore();
    await store.load('script-1');

    expect(store.noteFor('line-1')?.intention).toBe('mă tem');
    expect(store.noteFor('line-2')).toBeNull();
  });

  it('ignores a late answer for a script that was left', async () => {
    const slow = deferred<{ items: LineNote[] }>();
    api.listLineNotes.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ items: [] });
    const store = useNoteStore();

    const first = store.load('script-1');
    await store.load('script-2');
    slow.resolve({ items: [note('line-1', 'veche')] });
    await first;

    expect(store.noteFor('line-1')).toBeNull();
  });

  it('does not open the editor when the notes could not be loaded', async () => {
    api.listLineNotes.mockRejectedValue(new Error('offline'));
    const store = useNoteStore();

    await store.load('script-1');
    store.startEditing('line-1');

    expect(store.loadError).toBe('offline');
    expect(store.isEditing).toBe(false);
  });
});

describe('editing', () => {
  it('starts from the saved note and stores the answer', async () => {
    const saved = note('line-1', 'o ironizez');
    api.saveLineNote.mockResolvedValue({ note: saved });
    const store = useNoteStore();
    await store.load('script-1');

    store.startEditing('line-1');
    expect(store.draft.intention).toBe('mă tem');
    store.setDraft('intention', ' o ironizez ');
    await store.saveEditing();

    expect(api.saveLineNote).toHaveBeenCalledWith('script-1', 'line-1', {
      intention: 'o ironizez',
      movement: null,
      emphasis: null,
    });
    expect(store.noteFor('line-1')).toEqual(saved);
    expect(store.isEditing).toBe(false);
  });

  it('removes a note saved empty', async () => {
    api.saveLineNote.mockResolvedValue({ note: null });
    const store = useNoteStore();
    await store.load('script-1');

    store.startEditing('line-1');
    store.setDraft('intention', '');
    await store.saveEditing();

    expect(store.noteFor('line-1')).toBeNull();
  });

  it('keeps the draft open when saving fails', async () => {
    api.saveLineNote.mockRejectedValue(new Error('offline'));
    const store = useNoteStore();
    await store.load('script-1');

    store.startEditing('line-1');
    store.setDraft('movement', 'spre ușă');
    await store.saveEditing();

    expect(store.saveError).toBe('offline');
    expect(store.draft.movement).toBe('spre ușă');
    expect(store.isEditing).toBe(true);
    expect(store.isSaving).toBe(false);
    expect(store.noteFor('line-1')?.intention).toBe('mă tem');
  });

  it('forgets everything on reset, even a save still on its way', async () => {
    const slow = deferred<{ note: LineNote | null }>();
    api.saveLineNote.mockReturnValue(slow.promise);
    const store = useNoteStore();
    await store.load('script-1');
    store.startEditing('line-1');

    const saving = store.saveEditing();
    store.reset();
    slow.resolve({ note: note('line-1', 'târziu') });
    await saving;

    expect(store.noteFor('line-1')).toBeNull();
    expect(store.isSaving).toBe(false);
  });
});
