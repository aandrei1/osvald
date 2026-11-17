import type { Character, Line, Script, ScriptDetail } from '@osvald/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listScripts: vi.fn(),
  getScript: vi.fn(),
  uploadScript: vi.fn(),
  reparseScript: vi.fn(),
  previewReparse: vi.fn(),
  previewDelete: vi.fn(),
  deleteScript: vi.fn(),
  reviseLine: vi.fn(),
  castVoice: vi.fn(),
}));

vi.mock('@/services/api', () => ({
  api,
  ApiError: class ApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  toErrorMessage: (error: unknown) => (error instanceof Error ? error.message : 'Unexpected error'),
}));

import { ApiError } from '@/services/api';

import { useScriptStore } from './scriptStore';

const WORKSPACE_ID = '0b6f2a52-3c1d-4e5f-8a9b-0c1d2e3f4a5b';

const SCRIPT: Script = {
  id: '7f5d0f8e-6e1a-4f1e-9b2a-1c2d3e4f5a6b',
  workspaceId: WORKSPACE_ID,
  userId: '7f5d0f8e-6e1a-4f1e-9b2a-1c2d3e4f5a6e',
  title: 'Avarul',
  author: 'Molière',
  description: null,
  stage: 'in_review',
  stageEnteredAt: '2026-10-18T12:00:00.000Z',
  sourceFileName: 'avarul.pdf',
  pageCount: 286,
  parseError: null,
  createdAt: '2026-10-18T12:00:00.000Z',
  updatedAt: '2026-10-18T12:00:00.000Z',
};

const DETAIL: ScriptDetail = { ...SCRIPT, scenes: [], characters: [] };

beforeEach(() => {
  setActivePinia(createPinia());
  api.listScripts.mockReset();
  api.getScript.mockReset();
  api.uploadScript.mockReset();
  api.reparseScript.mockReset();
  api.previewReparse.mockReset();
  api.previewDelete.mockReset();
  api.deleteScript.mockReset();
  api.reviseLine.mockReset();
  api.castVoice.mockReset();
});

afterEach(() => {
  // Polling timers must not outlive a test.
  useScriptStore().stopWatching();
});

describe('fetchScripts', () => {
  it("loads one workspace's library and reports the total", async () => {
    api.listScripts.mockResolvedValue({ items: [SCRIPT], total: 1 });

    const store = useScriptStore();
    await store.fetchScripts(WORKSPACE_ID);

    expect(api.listScripts).toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID });
    expect(store.scripts).toEqual([SCRIPT]);
    expect(store.total).toBe(1);
    expect(store.isLoading).toBe(false);
    expect(store.error).toBeNull();
  });

  it('drops a slow answer for a workspace the user has left', async () => {
    let answerFirst: (value: unknown) => void = () => undefined;
    api.listScripts
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValueOnce({ items: [], total: 0 });

    const store = useScriptStore();
    const first = store.fetchScripts(WORKSPACE_ID);
    await store.fetchScripts('1c7e3b63-4d2e-4f60-9bac-1d2e3f4a5b6c');
    answerFirst({ items: [SCRIPT], total: 1 });
    await first;

    expect(store.scripts).toEqual([]);
  });

  it('surfaces a failure as a readable error', async () => {
    api.listScripts.mockRejectedValue(new Error('Network down'));

    const store = useScriptStore();
    await store.fetchScripts(WORKSPACE_ID);

    expect(store.scripts).toEqual([]);
    expect(store.error).toBe('Network down');
    expect(store.isLoading).toBe(false);
  });
});

describe('fetchScriptDetail', () => {
  it('caches the open script until a force refresh', async () => {
    api.getScript.mockResolvedValue(DETAIL);

    const store = useScriptStore();
    await store.fetchScriptDetail(SCRIPT.id);
    await store.fetchScriptDetail(SCRIPT.id);

    expect(api.getScript).toHaveBeenCalledTimes(1);
    expect(store.currentScript).toEqual(DETAIL);

    await store.fetchScriptDetail(SCRIPT.id, { force: true });
    expect(api.getScript).toHaveBeenCalledTimes(2);
  });

  it('clears the open script when the request fails', async () => {
    api.getScript.mockRejectedValue(new Error('Not found'));

    const store = useScriptStore();
    await store.fetchScriptDetail(SCRIPT.id);

    expect(store.currentScript).toBeNull();
    expect(store.error).toBe('Not found');
  });
});

describe('uploadScript', () => {
  it('adds the uploaded script and starts watching the extraction', async () => {
    const extracting: Script = { ...SCRIPT, stage: 'extracting' };
    api.uploadScript.mockResolvedValue({ script: extracting });

    const store = useScriptStore();
    const uploaded = await store.uploadScript({
      workspaceId: WORKSPACE_ID,
      file: new File(['%PDF-1.7'], 'avarul.pdf', { type: 'application/pdf' }),
    });

    expect(uploaded).toEqual(extracting);
    expect(store.scripts).toEqual([extracting]);
    expect(store.parsingIds).toContain(SCRIPT.id);
  });

  it('returns null and records the error when the upload fails', async () => {
    api.uploadScript.mockRejectedValue(new Error('Only PDF files are supported'));

    const store = useScriptStore();
    const uploaded = await store.uploadScript({
      workspaceId: WORKSPACE_ID,
      file: new File(['not a pdf'], 'notes.txt', { type: 'text/plain' }),
    });

    expect(uploaded).toBeNull();
    expect(store.error).toBe('Only PDF files are supported');
  });
});

describe('reparseScript', () => {
  it('merges the new stage and resumes watching the extraction', async () => {
    api.reparseScript.mockResolvedValue({
      script: { ...SCRIPT, stage: 'extracting' },
    });

    api.listScripts.mockResolvedValue({ items: [SCRIPT], total: 1 });

    const store = useScriptStore();
    await store.fetchScripts(WORKSPACE_ID);
    await expect(store.reparseScript(SCRIPT.id)).resolves.toBe(true);

    expect(api.reparseScript).toHaveBeenCalledWith(SCRIPT.id, 'in_review');
    expect(store.scripts[0]?.stage).toBe('extracting');
    expect(store.parsingIds).toContain(SCRIPT.id);
  });
});

describe('previewLoss', () => {
  const SUMMARY = {
    sceneCount: 3,
    lineCount: 120,
    characterCount: 6,
    editedLineCount: 0,
    synthesizedCharacterCount: 0,
  };

  it('asks the server what a reparse or a delete would remove', async () => {
    api.previewReparse.mockResolvedValue(SUMMARY);
    api.previewDelete.mockResolvedValue({ ...SUMMARY, lineCount: 121 });

    const store = useScriptStore();

    await expect(store.previewLoss(SCRIPT.id, 'reparse')).resolves.toEqual(SUMMARY);
    await expect(store.previewLoss(SCRIPT.id, 'delete')).resolves.toMatchObject({ lineCount: 121 });
    expect(api.previewReparse).toHaveBeenCalledWith(SCRIPT.id);
    expect(api.previewDelete).toHaveBeenCalledWith(SCRIPT.id);
  });

  it('answers null and keeps the error when the summary fails', async () => {
    api.previewDelete.mockRejectedValue(new Error('Script was not found'));

    const store = useScriptStore();

    await expect(store.previewLoss(SCRIPT.id, 'delete')).resolves.toBeNull();
    expect(store.error).toBe('Script was not found');
  });
});

describe('deleteScript', () => {
  it('removes the script from the library and closes it', async () => {
    api.listScripts.mockResolvedValue({ items: [SCRIPT], total: 1 });
    api.getScript.mockResolvedValue(DETAIL);
    api.deleteScript.mockResolvedValue(null);

    const store = useScriptStore();
    await store.fetchScripts(WORKSPACE_ID);
    await store.fetchScriptDetail(SCRIPT.id);

    await expect(store.deleteScript(SCRIPT.id)).resolves.toBe(true);

    expect(api.deleteScript).toHaveBeenCalledWith(SCRIPT.id, 'in_review');
    expect(store.scripts).toEqual([]);
    expect(store.total).toBe(0);
    expect(store.currentScript).toBeNull();
  });

  it('keeps the library intact when the delete fails', async () => {
    api.listScripts.mockResolvedValue({ items: [SCRIPT], total: 1 });
    api.deleteScript.mockRejectedValue(new Error('Not found'));

    const store = useScriptStore();
    await store.fetchScripts(WORKSPACE_ID);

    await expect(store.deleteScript(SCRIPT.id)).resolves.toBe(false);

    expect(store.scripts).toEqual([SCRIPT]);
    expect(store.error).toBe('Not found');
  });
});

describe('review', () => {
  const ISO = '2026-10-18T12:00:00.000Z';
  const LINE: Line = {
    id: 'line-1',
    sceneId: 'scene-1',
    characterId: 'harpagon',
    orderIndex: 0,
    type: 'dialogue',
    speakerLabel: 'HARPAGON',
    text: 'Nimic, tată.',
    originalText: null,
    audioState: 'none',
    createdAt: ISO,
    updatedAt: ISO,
  };
  const CHARACTER: Character = {
    id: 'harpagon',
    scriptId: SCRIPT.id,
    name: 'Harpagon',
    description: null,
    aliases: [],
    gender: 'unknown',
    genderSource: 'auto',
    voiceId: null,
    createdAt: ISO,
    updatedAt: ISO,
  };
  const REVIEWED: ScriptDetail = {
    ...SCRIPT,
    characters: [CHARACTER],
    scenes: [
      {
        id: 'scene-1',
        scriptId: SCRIPT.id,
        orderIndex: 0,
        number: '1',
        title: 'Scena 1',
        synopsis: null,
        pageStart: null,
        pageEnd: null,
        createdAt: ISO,
        updatedAt: ISO,
        lines: [LINE, { ...LINE, id: 'line-2', orderIndex: 1 }],
      },
    ],
  };

  it('replaces only the revised line with the server version', async () => {
    api.reviseLine.mockResolvedValue({ ...LINE, text: 'Altfel.', originalText: LINE.text });

    const store = useScriptStore();
    store.currentScript = REVIEWED;

    await expect(store.reviseLine('line-1', 'Altfel.')).resolves.toBe(true);

    expect(api.reviseLine).toHaveBeenCalledWith(SCRIPT.id, 'line-1', 'Altfel.', 'in_review');
    const [first, second] = store.currentScript?.scenes[0]?.lines ?? [];
    expect(first).toMatchObject({ text: 'Altfel.', originalText: 'Nimic, tată.' });
    expect(second?.text).toBe('Nimic, tată.');
  });

  it('keeps the text and reports why when the server refuses the revision', async () => {
    api.reviseLine.mockRejectedValue(
      new Error('Text cannot be changed while the script is synthesizing'),
    );

    const store = useScriptStore();
    store.currentScript = REVIEWED;

    await expect(store.reviseLine('line-1', 'Altfel.')).resolves.toBe(false);

    expect(store.currentScript?.scenes[0]?.lines[0]?.text).toBe('Nimic, tată.');
    expect(store.error).toContain('synthesizing');
  });

  it('stores the cast voice on the character', async () => {
    api.castVoice.mockResolvedValue({ ...CHARACTER, voiceId: 'piper:ro-emil' });

    const store = useScriptStore();
    store.currentScript = REVIEWED;

    await expect(store.castVoice('harpagon', 'piper:ro-emil')).resolves.toBe(true);

    expect(api.castVoice).toHaveBeenCalledWith(SCRIPT.id, 'harpagon', 'piper:ro-emil', 'in_review');
    expect(store.currentScript?.characters[0]?.voiceId).toBe('piper:ro-emil');
  });

  describe('when the script moved on since the client last saw it', () => {
    const conflict = () => new ApiError('Script changed in the meantime', 409);

    it('reloads the script and asks the user to look again, without applying the edit', async () => {
      api.reviseLine.mockRejectedValue(conflict());
      api.getScript.mockResolvedValue({ ...REVIEWED, stage: 'synthesizing' });

      const store = useScriptStore();
      store.currentScript = REVIEWED;

      await expect(store.reviseLine('line-1', 'Altfel.')).resolves.toBe(false);

      expect(api.getScript).toHaveBeenCalledWith(SCRIPT.id);
      expect(store.currentScript?.stage).toBe('synthesizing');
      expect(store.currentScript?.scenes[0]?.lines[0]?.text).toBe('Nimic, tată.');
      expect(store.error).toMatch(/changed in the meantime/);
    });

    it('sends the reloaded stage on the next try', async () => {
      api.reviseLine.mockRejectedValueOnce(conflict());
      api.getScript.mockResolvedValue({ ...REVIEWED, stage: 'ready' });
      api.reviseLine.mockResolvedValue({ ...LINE, text: 'Altfel.', originalText: LINE.text });

      const store = useScriptStore();
      store.currentScript = REVIEWED;

      await store.reviseLine('line-1', 'Altfel.');
      await expect(store.reviseLine('line-1', 'Altfel.')).resolves.toBe(true);

      expect(api.reviseLine).toHaveBeenLastCalledWith(SCRIPT.id, 'line-1', 'Altfel.', 'ready');
      expect(store.error).toBeNull();
    });

    it('keeps the script in the library when a stale delete is refused', async () => {
      api.listScripts.mockResolvedValue({ items: [SCRIPT], total: 1 });
      api.deleteScript.mockRejectedValue(conflict());
      api.getScript.mockResolvedValue({ ...DETAIL, stage: 'extracting' });

      const store = useScriptStore();
      await store.fetchScripts(WORKSPACE_ID);

      await expect(store.deleteScript(SCRIPT.id)).resolves.toBe(false);

      expect(store.scripts[0]?.stage).toBe('extracting');
      expect(store.total).toBe(1);
    });
  });

  it('re-reads a ready script when a new voice makes its audio stale', async () => {
    api.castVoice.mockResolvedValue({ ...CHARACTER, voiceId: 'piper:ro-emil' });
    api.getScript.mockResolvedValue({ ...REVIEWED, stage: 'ready' });

    const store = useScriptStore();
    store.currentScript = { ...REVIEWED, stage: 'ready' };

    await store.castVoice('harpagon', 'piper:ro-emil');

    expect(api.getScript).toHaveBeenCalledWith(SCRIPT.id);
  });
});
