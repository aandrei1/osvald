import type { VoiceCatalog } from '../ports/voice-catalog.js';
import type { TtsClient } from '../services/tts.client.js';

/** The voice list of `packages/tts-service`. A `TtsServiceError` (503 when unreachable) passes through. */
export function createTtsVoiceCatalog(client: TtsClient): VoiceCatalog {
  return {
    async has(voiceId: string): Promise<boolean> {
      const { voices } = await client.listVoices();
      return voices.some((voice) => voice.id === voiceId);
    },
  };
}
