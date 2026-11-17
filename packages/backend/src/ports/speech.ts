export type SpeechFailureKind =
  /** The provider is throttling; try again after `retryAfterSeconds`. */
  | 'busy'
  /** The service cannot be reached, or its key was rejected. */
  | 'unavailable'
  /** The provider refused or failed this request. */
  | 'failed';

export class SpeechError extends Error {
  readonly kind: SpeechFailureKind;
  readonly retryAfterSeconds: number | null;

  constructor(kind: SpeechFailureKind, message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'SpeechError';
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface StoredSpeech {
  /** Where `AudioStore.read` finds the audio. */
  key: string;
  /** False when the line was already stored and nothing reached the provider. */
  stored: boolean;
  /** What the provider charged; 0 for a line already stored. */
  billedCharacters: number;
}

export interface PreviewSpeech {
  audio: Buffer;
  contentType: string;
  /** 0 when the service had the line rendered already. */
  billedCharacters: number;
}

/** Turns text into speech. Throws `SpeechError`. */
export interface SpeechPort {
  /** Renders a line into the permanent store, unless it is already there. */
  store(text: string, voiceId: string): Promise<StoredSpeech>;
  /** Renders a line for listening only; it is not kept. */
  preview(text: string, voiceId: string): Promise<PreviewSpeech>;
}
