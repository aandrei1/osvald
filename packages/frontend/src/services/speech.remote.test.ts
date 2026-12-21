import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  speak: vi.fn(),
  lineAudio: vi.fn(),
  listTtsVoices: vi.fn(),
}));

vi.mock('./api', () => ({
  api,
  ApiError: class ApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

import { ApiError } from './api';
import type { SpeakRequest, SpeechService } from './speech';
import { RemoteSpeechService } from './speech.remote';

const ALINA = 'azure:ro-RO-AlinaNeural';
const STORED = { scriptId: 'script-1', lineId: 'line-1' };

function fakeFallback(): SpeechService & { speak: ReturnType<typeof vi.fn> } {
  return {
    platform: 'web',
    isSupported: () => true,
    listVoices: async () => [],
    speak: vi.fn(async () => 'completed' as const),
    cancel: vi.fn(),
  };
}

beforeEach(() => {
  api.speak.mockReset();
  api.lineAudio.mockReset();
});

describe('stored audio', () => {
  it('prefetches a stored line from the line audio route, not from /tts/speak', async () => {
    api.lineAudio.mockResolvedValue(new Blob(['RIFF']));
    const service = new RemoteSpeechService(fakeFallback());
    const request: SpeakRequest = { text: 'Nimic.', voiceId: ALINA, stored: STORED };

    service.prefetch(request);
    service.prefetch(request);
    await Promise.resolve();

    expect(api.lineAudio).toHaveBeenCalledTimes(1);
    expect(api.lineAudio).toHaveBeenCalledWith('script-1', 'line-1');
    expect(api.speak).not.toHaveBeenCalled();
  });

  it('reads a line whose stored audio is gone with the local engine, without giving up the server', async () => {
    api.lineAudio.mockRejectedValue(new ApiError('gone', 404));
    const fallback = fakeFallback();
    const service = new RemoteSpeechService(fallback);

    const outcome = await service.speak({
      text: 'Nimic.',
      voiceId: ALINA,
      lang: 'ro-RO',
      stored: STORED,
    });

    expect(outcome).toBe('completed');
    // The local engine knows nothing of an Azure voice id, and is not handed the stored reference.
    expect(fallback.speak).toHaveBeenCalledWith({ text: 'Nimic.', voiceId: null, lang: 'ro-RO' });
    expect(service.isDegraded).toBe(false);
  });

  it('degrades to the local engine when the server cannot be reached', async () => {
    api.lineAudio.mockRejectedValue(new Error('offline'));
    const fallback = fakeFallback();
    const service = new RemoteSpeechService(fallback);

    await service.speak({ text: 'Nimic.', voiceId: ALINA, stored: STORED });

    expect(service.isDegraded).toBe(true);
    expect(fallback.speak).toHaveBeenCalledWith(expect.objectContaining({ voiceId: null }));
  });

  it('never hands an Azure voice id to the local engine, even for a line with no stored audio', async () => {
    const fallback = fakeFallback();
    const service = new RemoteSpeechService(fallback);

    await service.speak({ text: 'Nimic.', voiceId: null, lang: 'ro-RO' });

    expect(fallback.speak).toHaveBeenCalledWith({ text: 'Nimic.', voiceId: null, lang: 'ro-RO' });
    expect(api.lineAudio).not.toHaveBeenCalled();
  });
});

describe('degrading to local voices', () => {
  const request: SpeakRequest = { text: 'Nimic.', voiceId: 'piper:liana', lang: 'ro-RO' };

  it.each([400, 404, 413, 429, 500])(
    'keeps using the server after a %i, which concerns one line',
    async (status) => {
      api.speak.mockRejectedValue(new ApiError('no', status));
      const fallback = fakeFallback();
      const service = new RemoteSpeechService(fallback);

      await service.speak(request);

      expect(fallback.speak).toHaveBeenCalledTimes(1);
      expect(service.isDegraded).toBe(false);
    },
  );

  it.each([
    ['a network failure', new TypeError('Failed to fetch')],
    ['a timeout', new ApiError('The request timed out', 0)],
    ['a gateway error', new ApiError('bad gateway', 502)],
    ['an unavailable service', new ApiError('unreachable', 503)],
    ['a gateway timeout', new ApiError('gateway timeout', 504)],
  ])('degrades after %s', async (_name, error) => {
    api.speak.mockRejectedValue(error);
    const service = new RemoteSpeechService(fakeFallback());

    await service.speak(request);

    expect(service.isDegraded).toBe(true);
  });

  it('stays silent when a failing line was cancelled while it was loading', async () => {
    let fail: (error: Error) => void = () => undefined;
    api.speak.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const fallback = fakeFallback();
    const service = new RemoteSpeechService(fallback);

    const speaking = service.speak(request);
    service.cancel();
    fail(new ApiError('no', 500));

    await expect(speaking).resolves.toBe('interrupted');
    expect(fallback.speak).not.toHaveBeenCalled();
  });
});
