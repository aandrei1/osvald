import { ttsVoicesResponseSchema, type TtsVoicesResponse } from '@osvald/shared';
import { z } from 'zod';

import { env } from '../config/env.js';

/**
 * Client for the Python TTS service (`packages/tts-service`).
 *
 * The wire format is defined by that service — see
 * `packages/tts-service/app/schemas.py`. The voice list happens to match the
 * shared schema exactly, so that one is reused; the audio response is bytes
 * and has nothing to validate.
 */

/** Raised when the TTS service answers with an error status. */
export class TtsServiceError extends Error {
  readonly statusCode: number;
  /** From `Retry-After` on a 429, when the service sent one. */
  readonly retryAfterSeconds: number | null;

  constructor(message: string, statusCode: number, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'TtsServiceError';
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SynthesizedSpeech {
  audio: Buffer;
  contentType: string;
  /** Whether the service already had this line rendered. */
  cached: boolean;
  /** What a metered provider charged for this response; 0 for a cache hit. */
  billedCharacters: number;
}

export interface StoredLine {
  key: string;
  stored: boolean;
  billedCharacters: number;
}

export interface TtsClient {
  /** `GET /voices` — what the loaded engines can speak with. */
  listVoices(): Promise<TtsVoicesResponse>;
  /** `POST /synthesize` — one line in, WAV out. */
  synthesize(text: string, voiceId: string): Promise<SynthesizedSpeech>;
  /** `POST /store` — renders into the permanent store unless the line is there. */
  storeLine(text: string, voiceId: string): Promise<StoredLine>;
  /** `GET /store/{key}` — null when nothing is stored under the key. */
  readStored(key: string): Promise<Buffer | null>;
  /** `POST /store/prune` — returns how many files were deleted. */
  pruneStore(keep: readonly string[]): Promise<number>;
  /** `GET /health` — used by the backend health probe. */
  isHealthy(): Promise<boolean>;
}

/** The service reports its own failures as `{ "detail": "..." }`. */
const storeResponseSchema = z.object({
  key: z.string(),
  stored: z.boolean(),
  billed_characters: z.number().int().nonnegative(),
});

const pruneResponseSchema = z.object({ removed: z.number().int().nonnegative() });

const errorBodySchema = z.object({ detail: z.unknown() });

async function describeFailure(response: Response): Promise<string> {
  const payload: unknown = await response.json().catch(() => null);
  const parsed = errorBodySchema.safeParse(payload);

  if (parsed.success && typeof parsed.data.detail === 'string') {
    return parsed.data.detail;
  }

  return `TTS service responded with HTTP ${response.status}`;
}

function retryAfterOf(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

async function failure(response: Response): Promise<TtsServiceError> {
  return new TtsServiceError(
    await describeFailure(response),
    response.status,
    retryAfterOf(response),
  );
}

function unreachable(error: unknown): TtsServiceError {
  return new TtsServiceError(
    `TTS service at ${env.TTS_SERVICE_URL} is unreachable: ${
      error instanceof Error ? error.message : 'unknown error'
    }`,
    503,
  );
}

async function send(url: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw unreachable(error);
  }
}

export function createTtsClient(): TtsClient {
  return {
    async listVoices(): Promise<TtsVoicesResponse> {
      let response: Response;

      try {
        response = await fetch(`${env.TTS_SERVICE_URL}/voices`, {
          signal: AbortSignal.timeout(env.TTS_REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw unreachable(error);
      }

      if (!response.ok) {
        throw await failure(response);
      }

      return ttsVoicesResponseSchema.parse(await response.json());
    },

    async synthesize(text, voiceId): Promise<SynthesizedSpeech> {
      let response: Response;

      try {
        response = await fetch(`${env.TTS_SERVICE_URL}/synthesize`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, voice_id: voiceId }),
          signal: AbortSignal.timeout(env.TTS_SYNTHESIS_TIMEOUT_MS),
        });
      } catch (error) {
        throw unreachable(error);
      }

      if (!response.ok) {
        throw await failure(response);
      }

      return {
        audio: Buffer.from(await response.arrayBuffer()),
        contentType: response.headers.get('content-type') ?? 'audio/wav',
        cached: response.headers.get('x-tts-cache') === 'hit',
        billedCharacters: Number(response.headers.get('x-tts-billed-characters') ?? 0) || 0,
      };
    },

    async storeLine(text, voiceId): Promise<StoredLine> {
      const response = await send(`${env.TTS_SERVICE_URL}/store`, env.TTS_SYNTHESIS_TIMEOUT_MS, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice_id: voiceId }),
      });

      if (!response.ok) {
        throw await failure(response);
      }

      const body = storeResponseSchema.parse(await response.json());
      return { key: body.key, stored: body.stored, billedCharacters: body.billed_characters };
    },

    async readStored(key): Promise<Buffer | null> {
      const response = await send(
        `${env.TTS_SERVICE_URL}/store/${encodeURIComponent(key)}`,
        env.TTS_SYNTHESIS_TIMEOUT_MS,
      );

      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw await failure(response);
      }

      return Buffer.from(await response.arrayBuffer());
    },

    async pruneStore(keep): Promise<number> {
      const response = await send(
        `${env.TTS_SERVICE_URL}/store/prune`,
        env.TTS_SYNTHESIS_TIMEOUT_MS,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keep }),
        },
      );

      if (!response.ok) {
        throw await failure(response);
      }

      return pruneResponseSchema.parse(await response.json()).removed;
    },

    async isHealthy(): Promise<boolean> {
      try {
        const response = await fetch(`${env.TTS_SERVICE_URL}/health`, {
          signal: AbortSignal.timeout(1_500),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
