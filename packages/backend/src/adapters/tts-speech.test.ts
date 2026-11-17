import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpeechError } from '../ports/speech.js';
import { createTtsClient } from '../services/tts.client.js';
import { createTtsAudioStore, createTtsSpeech } from './tts-speech.js';

function respond(body: ConstructorParameters<typeof Response>[0], init: ResponseInit): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, init)),
  );
}

function adapters() {
  const client = createTtsClient();
  return { speech: createTtsSpeech(client), audio: createTtsAudioStore(client) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createTtsSpeech', () => {
  it('stores a line and reports what was billed', async () => {
    respond(JSON.stringify({ key: 'a'.repeat(32), stored: true, billed_characters: 29 }), {
      status: 200,
    });

    await expect(
      adapters().speech.store('Bună ziua & Ţara noastră.', 'azure:ro-RO-AlinaNeural'),
    ).resolves.toEqual({
      key: 'a'.repeat(32),
      stored: true,
      billedCharacters: 29,
    });
  });

  it('reads the billed characters of a preview from the header', async () => {
    respond(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'audio/wav', 'x-tts-billed-characters': '12' },
    });

    const preview = await adapters().speech.preview('Salut', 'azure:ro-RO-AlinaNeural');

    expect(preview.billedCharacters).toBe(12);
    expect(preview.audio.length).toBe(3);
  });

  it('turns a 429 into a busy error that keeps Retry-After', async () => {
    respond(JSON.stringify({ detail: 'slow down' }), {
      status: 429,
      headers: { 'retry-after': '7' },
    });

    await expect(adapters().speech.store('x', 'azure:v')).rejects.toMatchObject({
      name: 'SpeechError',
      kind: 'busy',
      retryAfterSeconds: 7,
    });
  });

  it.each([
    [503, 'unavailable'],
    [502, 'failed'],
    [404, 'failed'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    respond(JSON.stringify({ detail: 'no' }), { status });

    const error = await adapters()
      .speech.store('x', 'azure:v')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SpeechError);
    expect(error).toMatchObject({ kind });
  });

  it('treats an unreachable service as unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))),
    );

    await expect(adapters().speech.store('x', 'azure:v')).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });
});

describe('createTtsAudioStore', () => {
  it('returns null for a key that is not stored', async () => {
    respond(JSON.stringify({ detail: 'Not stored' }), { status: 404 });

    await expect(adapters().audio.read('b'.repeat(32))).resolves.toBeNull();
  });

  it('returns the audio of a stored key', async () => {
    respond(new Uint8Array([9, 9]), { status: 200 });

    await expect(adapters().audio.read('b'.repeat(32))).resolves.toEqual(Buffer.from([9, 9]));
  });

  it('prunes with the keys to keep and returns how many were removed', async () => {
    respond(JSON.stringify({ removed: 3 }), { status: 200 });

    await expect(adapters().audio.prune(['c'.repeat(32)])).resolves.toBe(3);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call?.[0]).toMatch(/\/store\/prune$/);
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ keep: ['c'.repeat(32)] });
  });
});
