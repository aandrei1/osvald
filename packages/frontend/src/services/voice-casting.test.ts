import type { Character, Gender, Line, SceneWithLines } from '@osvald/shared';
import { describe, expect, it } from 'vitest';

import type { SpeechVoice } from './speech';
import {
  assignVoicesForNewCharacters,
  detectScriptLanguage,
  LANGUAGE_SAMPLE_LINES,
  languageOf,
  offlineVoicesForAzureRoles,
  voiceForLine,
  voicesCastByEditor,
} from './voice-casting';

/**
 * These rules decide which voice reads which character. Getting them wrong is
 * immediately audible: two roles with the same voice make a rehearsal
 * impossible to follow, and an English voice on Romanian text is noise.
 */

const ISO = '2026-10-18T12:00:00.000Z';

function line(overrides: Partial<Line> = {}): Line {
  return {
    id: 'line-1',
    sceneId: 'scene-1',
    characterId: null,
    orderIndex: 0,
    type: 'dialogue',
    speakerLabel: null,
    text: 'x',
    originalText: null,
    audioState: 'none',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function scene(lines: Line[]): SceneWithLines {
  return {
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
    lines,
  };
}

function character(id: string, gender: Gender = 'unknown'): Character {
  return {
    id,
    scriptId: 'script-1',
    name: id,
    description: null,
    aliases: [],
    gender,
    genderSource: 'auto',
    voiceId: null,
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function voice(
  id: string,
  lang: string,
  isDefault = false,
  gender: Gender = 'unknown',
): SpeechVoice {
  return { id, name: id, lang, isDefault, source: 'server', gender };
}

describe('detectScriptLanguage', () => {
  it('detects Romanian', () => {
    expect(detectScriptLanguage([scene([line({ text: 'Nu știu ce să fac.' })])])).toBe('ro');
  });

  it('detects English', () => {
    expect(detectScriptLanguage([scene([line({ text: 'I do not know what to do.' })])])).toBe('en');
  });

  it('falls back to English for an empty script', () => {
    expect(detectScriptLanguage([])).toBe('en');
  });

  it('only samples the first lines of the script', () => {
    const english = Array.from({ length: LANGUAGE_SAMPLE_LINES }, (_, index) =>
      line({ id: `en-${index}`, text: 'the and you are' }),
    );
    const romanianTail = Array.from({ length: 200 }, (_, index) =>
      line({ id: `ro-${index}`, text: 'nu ce sa dar' }),
    );

    // Without the cap the much larger Romanian tail would win.
    expect(detectScriptLanguage([scene([...english, ...romanianTail])])).toBe('en');
  });
});

describe('languageOf', () => {
  it('detects the language of a line', () => {
    expect(languageOf(line({ text: 'Nu știu ce să fac.' }), 'en')).toBe('ro');
  });

  it('uses the script language when the line is too short to call', () => {
    expect(languageOf(line({ text: 'Da.' }), 'ro')).toBe('ro');
  });

  it('can switch language for a quoted line', () => {
    expect(languageOf(line({ text: 'I do not know what to do.' }), 'ro')).toBe('en');
  });
});

describe('voiceForLine', () => {
  const voices = [
    voice('ro:mihai', 'ro-RO'),
    voice('ro:amy', 'ro-RO', true),
    voice('en:one', 'en-US', true),
  ];

  const context = {
    scriptLanguage: 'ro' as const,
    scriptId: 'script-1',
    voices,
    voiceByCharacterId: { harpagon: 'ro:mihai' },
    offlineVoiceByCharacterId: {},
  };

  /** What a line with no stored audio and an offline voice looks like. */
  const offline = { stored: null, isOfflineFallback: false };

  it('uses the voice assigned to the character', () => {
    const result = voiceForLine(
      line({ characterId: 'harpagon', text: 'Nu știu ce să fac.' }),
      context,
    );

    expect(result).toEqual({ voiceId: 'ro:mihai', lang: 'ro-RO', ...offline });
  });

  it('picks the default voice when the character has none', () => {
    const result = voiceForLine(line({ characterId: 'elise', text: 'Nu știu.' }), context);

    expect(result).toEqual({ voiceId: 'ro:amy', lang: 'ro-RO', ...offline });
  });

  it('ignores a character voice when the line is in another language', () => {
    const result = voiceForLine(
      line({ characterId: 'harpagon', text: 'I do not know what to do.' }),
      context,
    );

    expect(result).toEqual({ voiceId: 'en:one', lang: 'en-US', ...offline });
  });

  it('tags a direction with the script language', () => {
    const result = voiceForLine(
      line({ characterId: null, type: 'direction', text: 'Nu știu.' }),
      context,
    );

    expect(result).toEqual({ voiceId: 'ro:amy', lang: 'ro-RO', ...offline });
  });

  it('reports no voice when the language has none', () => {
    const result = voiceForLine(line({ text: 'Nu știu.' }), {
      ...context,
      voices: [voice('en:one', 'en-US')],
    });

    expect(result).toEqual({ voiceId: null, lang: 'ro-RO', ...offline });
  });
});

describe('voiceForLine with Azure voices', () => {
  const alina = 'azure:ro-RO-AlinaNeural';
  const voices = [voice('ro:mihai', 'ro-RO'), voice('ro:amy', 'ro-RO', true)];

  const context = {
    scriptLanguage: 'ro' as const,
    scriptId: 'script-1',
    voices,
    voiceByCharacterId: { abigail: alina },
    offlineVoiceByCharacterId: { abigail: 'ro:amy' },
  };

  it('plays the stored audio of a line whose audio is up to date', () => {
    const result = voiceForLine(
      line({
        id: 'l7',
        characterId: 'abigail',
        text: 'Nu știu ce să fac.',
        audioState: 'up_to_date',
      }),
      context,
    );

    expect(result).toEqual({
      voiceId: alina,
      lang: 'ro-RO',
      stored: { scriptId: 'script-1', lineId: 'l7' },
      isOfflineFallback: false,
    });
  });

  it.each(['none', 'stale'] as const)(
    "reads a line whose audio is %s with the role's offline voice, and says so",
    (audioState) => {
      const result = voiceForLine(
        line({ characterId: 'abigail', text: 'Nu știu ce să fac.', audioState }),
        context,
      );

      expect(result).toEqual({
        voiceId: 'ro:amy',
        lang: 'ro-RO',
        stored: null,
        isOfflineFallback: true,
      });
    },
  );

  it('falls back to any voice of the language when the role has no offline voice yet', () => {
    const result = voiceForLine(line({ characterId: 'abigail', text: 'Nu știu ce să fac.' }), {
      ...context,
      offlineVoiceByCharacterId: {},
    });

    expect(result.voiceId).toBe('ro:amy');
    expect(result.isOfflineFallback).toBe(true);
  });

  it('is not a fallback for a role with an offline voice', () => {
    const result = voiceForLine(line({ characterId: 'harpagon', text: 'Nu știu ce să fac.' }), {
      ...context,
      voiceByCharacterId: { harpagon: 'ro:mihai' },
    });

    expect(result).toMatchObject({ voiceId: 'ro:mihai', stored: null, isOfflineFallback: false });
  });
});

describe('offlineVoicesForAzureRoles', () => {
  const alina = 'azure:ro-RO-AlinaNeural';
  const voices = [
    voice('ro:mihai', 'ro-RO', false, 'male'),
    voice('ro:amy', 'ro-RO', false, 'female'),
  ];

  it('casts only the Azure roles, by gender, from the offline voices', () => {
    const result = offlineVoicesForAzureRoles(
      [character('abigail', 'female'), character('proctor', 'male'), character('mary', 'female')],
      voices,
      'ro',
      { abigail: alina, proctor: alina, mary: 'ro:amy' },
    );

    expect(result).toEqual({ abigail: 'ro:amy', proctor: 'ro:mihai' });
  });

  it('is empty when no role has an Azure voice', () => {
    expect(
      offlineVoicesForAzureRoles([character('mary', 'female')], voices, 'ro', { mary: 'ro:amy' }),
    ).toEqual({});
  });
});

describe('assignVoicesForNewCharacters', () => {
  const voices = [voice('ro:mihai', 'ro-RO'), voice('ro:amy', 'ro-RO')];

  it('assigns only the characters that have no voice', () => {
    const result = assignVoicesForNewCharacters(
      [character('a'), character('b'), character('c')],
      voices,
      'ro',
      { a: 'ro:amy' },
    );

    // `ro:amy` is taken, so the first new role gets the idle voice.
    expect(result).toEqual({ b: 'ro:mihai', c: 'ro:mihai' });
  });

  it('casts women and men from voices of their own gender', () => {
    const cast = [
      voice('ro:mihai', 'ro-RO', false, 'male'),
      voice('ro:radu', 'ro-RO', false, 'male'),
      voice('ro:ana', 'ro-RO', false, 'female'),
    ];

    expect(
      assignVoicesForNewCharacters(
        [character('veta', 'female'), character('chiriac', 'male'), character('zita', 'female')],
        cast,
        'ro',
        { dumitrache: 'ro:mihai' },
      ),
    ).toEqual({ veta: 'ro:ana', chiriac: 'ro:radu', zita: 'ro:ana' });
  });

  it('returns nothing when every character already has a voice', () => {
    expect(assignVoicesForNewCharacters([character('a')], voices, 'ro', { a: 'ro:mihai' })).toEqual(
      {},
    );
  });

  it('returns nothing when there is no voice for the language', () => {
    expect(
      assignVoicesForNewCharacters([character('a')], [voice('en:one', 'en-US')], 'ro', {}),
    ).toEqual({});
  });

  it('handles an empty cast', () => {
    expect(assignVoicesForNewCharacters([], voices, 'ro', {})).toEqual({});
  });
});

describe('voicesCastByEditor', () => {
  const voices = [
    voice('piper:ro-alina', 'ro-RO', false, 'female'),
    voice('piper:ro-emil', 'ro-RO'),
  ];

  it('keeps the server casting for roles whose voice the engine offers', () => {
    const cast = voicesCastByEditor(
      [
        { ...character('elise'), voiceId: 'piper:ro-alina' },
        { ...character('harpagon'), voiceId: null },
      ],
      voices,
    );

    expect(cast).toEqual({ elise: 'piper:ro-alina' });
  });

  it('ignores a voice this device does not list, as when it fell back to its own engine', () => {
    const deviceVoices = [voice('device:ro', 'ro-RO')];

    expect(
      voicesCastByEditor([{ ...character('elise'), voiceId: 'piper:ro-alina' }], deviceVoices),
    ).toEqual({});
  });
});
