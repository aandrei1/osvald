import type { Character, Line, ScriptDetail } from '@osvald/shared';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SpeechModule from '@/services/speech';

/**
 * The review screen's state: filters, the line being edited and the voice
 * list. The data and the saving go through `scriptStore` and the server.
 */

const api = vi.hoisted(() => ({
  reviseLine: vi.fn(),
  castVoice: vi.fn(),
  listTtsVoices: vi.fn(),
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

const speech: SpeechModule.SpeechService = {
  platform: 'web',
  isSupported: () => true,
  listVoices: async () => [],
  speak: async () => 'completed',
  cancel: () => undefined,
};

vi.mock('@/services/speech', async (importOriginal) => ({
  ...(await importOriginal<typeof SpeechModule>()),
  getSpeechService: () => speech,
}));

import { useReviewStore } from './reviewStore';
import { useScriptStore } from './scriptStore';

const ISO = '2026-10-18T12:00:00.000Z';

function line(id: string, characterId: string | null, text: string): Line {
  return {
    id,
    sceneId: 'scene-1',
    characterId,
    orderIndex: 0,
    type: characterId === null ? 'direction' : 'dialogue',
    speakerLabel: null,
    text,
    originalText: null,
    audioState: 'none',
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function character(id: string, name: string, gender: Character['gender']): Character {
  return {
    id,
    scriptId: 'script-1',
    name,
    description: null,
    aliases: [],
    gender,
    genderSource: 'auto',
    voiceId: null,
    createdAt: ISO,
    updatedAt: ISO,
  };
}

const SCRIPT: ScriptDetail = {
  id: 'script-1',
  workspaceId: 'workspace-1',
  userId: 'user-1',
  title: 'Avarul',
  author: null,
  description: null,
  stage: 'in_review',
  stageEnteredAt: ISO,
  sourceFileName: 'avarul.pdf',
  pageCount: 2,
  parseError: null,
  createdAt: ISO,
  updatedAt: ISO,
  characters: [character('harpagon', 'Harpagon', 'male'), character('elise', 'Élise', 'female')],
  scenes: [
    {
      id: 'scene-1',
      scriptId: 'script-1',
      orderIndex: 0,
      number: '1',
      title: 'Scena 1',
      synopsis: null,
      pageStart: null,
      pageEnd: null,
      createdAt: ISO,
      updatedAt: ISO,
      lines: [
        line('a', 'harpagon', 'Nimic, tată, nu mai am ce să spun.'),
        line('b', 'elise', 'Nimic | tată'),
        line('c', null, '(Valère intră.)'),
      ],
    },
  ],
};

function openScript(stage: ScriptDetail['stage'] = 'in_review') {
  useScriptStore().currentScript = { ...SCRIPT, stage };
  return useReviewStore();
}

beforeEach(() => {
  setActivePinia(createPinia());
  api.reviseLine.mockReset();
  api.castVoice.mockReset();
  api.listTtsVoices.mockReset();
});

describe('filters', () => {
  it('shows every line, then only the suspect ones', () => {
    const store = openScript();
    expect(store.matchingCount).toBe(3);
    expect(store.suspectCount).toBe(1);

    store.setFilter({ suspectOnly: true });

    expect(store.page.groups.flatMap((group) => group.rows.map((row) => row.line.id))).toEqual([
      'b',
    ]);
  });

  it('starts over when a new script is opened', () => {
    const store = openScript();
    store.setFilter({ characterId: 'elise', suspectOnly: true });

    store.reset();

    expect(store.filter).toEqual({ suspectOnly: false, characterId: null, sceneId: null });
  });
});

describe('editing a line', () => {
  it('saves the draft through the server and closes the editor', async () => {
    api.reviseLine.mockResolvedValue({ ...line('b', 'elise', 'Nimic, tată'), originalText: 'x' });
    const store = openScript();

    store.startEditing(line('b', 'elise', 'Nimic | tată'));
    store.draft = '  Nimic, tată  ';
    await store.saveEditing();

    expect(api.reviseLine).toHaveBeenCalledWith('script-1', 'b', 'Nimic, tată', 'in_review');
    expect(store.editingLineId).toBeNull();
    expect(store.error).toBeNull();
  });

  it('sends nothing when the text did not change', async () => {
    const store = openScript();
    const current = line('a', 'harpagon', 'Nimic, tată, nu mai am ce să spun.');

    store.startEditing(current);
    await store.saveEditing();

    expect(api.reviseLine).not.toHaveBeenCalled();
    expect(store.editingLineId).toBeNull();
  });

  it('keeps the editor open and shows the reason when the server refuses', async () => {
    api.reviseLine.mockRejectedValue(
      new Error('Text cannot be changed while the script is synthesizing'),
    );
    const store = openScript();

    store.startEditing(line('b', 'elise', 'Nimic | tată'));
    store.draft = 'Nimic, tată';
    await store.saveEditing();

    expect(store.editingLineId).toBe('b');
    expect(store.error).toContain('synthesizing');
  });

  it('does not open an editor while the script is being voiced', () => {
    const store = openScript('synthesizing');

    store.startEditing(line('b', 'elise', 'Nimic | tată'));

    expect(store.editingLineId).toBeNull();
    expect(store.isEditable).toBe(false);
  });
});

describe('casting', () => {
  const VOICES = [
    { id: 'piper:ro-emil', name: 'Emil', language: 'ro', gender: 'male', provider: 'piper' },
    { id: 'piper:ro-alina', name: 'Alina', language: 'ro', gender: 'female', provider: 'piper' },
    { id: 'piper:en-sam', name: 'Sam', language: 'en', gender: 'male', provider: 'piper' },
  ];

  it("offers the script's language only, the role's gender first", async () => {
    api.listTtsVoices.mockResolvedValue({ voices: VOICES, engine: 'piper' });
    const store = openScript();
    await store.loadVoices();

    const forElise = store.voicesFor(store.characters[1] as Character);

    expect(forElise.map((voice) => voice.id)).toEqual(['piper:ro-alina', 'piper:ro-emil']);
  });

  it('says so when the speech server cannot be reached', async () => {
    api.listTtsVoices.mockRejectedValue(new Error('TTS service is unreachable'));
    const store = openScript();

    await store.loadVoices();

    expect(store.serverVoices).toEqual([]);
    expect(store.voiceError).toContain('unreachable');
  });

  it("previews a role's voice on its own first line", async () => {
    const speak = vi.spyOn(speech, 'speak');
    const store = openScript();

    await store.previewVoice('harpagon', 'piper:ro-emil');

    expect(speak).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Nimic, tată, nu mai am ce să spun.',
        voiceId: 'piper:ro-emil',
      }),
    );
    expect(store.previewingCharacterId).toBeNull();
  });
});
