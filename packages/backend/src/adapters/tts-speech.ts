import type { AudioStore } from '../ports/audio-store.js';
import { SpeechError, type SpeechPort } from '../ports/speech.js';
import { TtsServiceError, type TtsClient } from '../services/tts.client.js';

/** Maps what the TTS service answers onto the kinds a caller can act on. */
function toSpeechError(error: unknown): unknown {
  if (!(error instanceof TtsServiceError)) {
    return error;
  }

  if (error.statusCode === 429) {
    return new SpeechError('busy', error.message, error.retryAfterSeconds);
  }
  if (error.statusCode === 503) {
    return new SpeechError('unavailable', error.message);
  }
  return new SpeechError('failed', error.message);
}

async function mapped<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw toSpeechError(error);
  }
}

/** `SpeechPort` over `/store` and `/synthesize` of `packages/tts-service`. */
export function createTtsSpeech(client: TtsClient): SpeechPort {
  return {
    store: (text, voiceId) => mapped(client.storeLine(text, voiceId)),

    async preview(text, voiceId) {
      const { audio, contentType, billedCharacters } = await mapped(
        client.synthesize(text, voiceId),
      );
      return { audio, contentType, billedCharacters };
    },
  };
}

/** `AudioStore` over `/store/{key}` and `/store/prune`. */
export function createTtsAudioStore(client: TtsClient): AudioStore {
  return {
    read: (key) => client.readStored(key),
    prune: (keep) => client.pruneStore(keep),
  };
}
