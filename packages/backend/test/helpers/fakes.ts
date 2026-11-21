import type { Redis } from 'ioredis';
import { vi, type Mock } from 'vitest';

import { TtsServiceError } from '../../src/services/tts.client.js';
import type { Clock } from '../../src/ports/clock.js';
import type { EmailMessage, EmailSender } from '../../src/ports/email-sender.js';
import type {
  EnqueueOutcome,
  ExtractionJob,
  ExtractionQueue,
  RunRef,
} from '../../src/ports/extraction-queue.js';
import type { AudioStore } from '../../src/ports/audio-store.js';
import { SpeechError, type PreviewSpeech, type SpeechPort } from '../../src/ports/speech.js';
import type { SynthesisEnqueueOutcome, SynthesisQueue } from '../../src/ports/synthesis-queue.js';
import type { VoiceCatalog } from '../../src/ports/voice-catalog.js';
import type { QueueRegistry } from '../../src/queue/queues.js';

/**
 * Stand-ins for the two pieces of infrastructure the API only *uses* rather than
 * reasons about. Route tests care that a job was enqueued and that `/health`
 * reports a dependency, not that Redis/BullMQ are running.
 */

export interface FakeQueues {
  registry: QueueRegistry;
  /** `app.queues.scriptParsing.add` */
  add: Mock;
  /** `app.queues.scriptParsing.remove` */
  remove: Mock;
}

/** BullMQ queue registry that records calls instead of talking to Redis. */
export function createFakeQueues(): FakeQueues {
  const add = vi.fn(async (_name: string, _data: unknown, options?: { jobId?: string }) => ({
    id: options?.jobId ?? 'test-job',
  }));
  const remove = vi.fn(async () => 1);
  const getJob = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);

  const registry = {
    scriptParsing: { add, remove, getJob, close },
    close,
  } as unknown as QueueRegistry;

  return { registry, add, remove };
}

/**
 * In-memory `ExtractionQueue`. Like the BullMQ adapter it is idempotent per run:
 * a run that already has a job is not queued twice.
 */
export interface FakeExtractionQueue extends ExtractionQueue {
  /** Every job ever accepted, in order. */
  jobs: ExtractionJob[];
  enqueue: Mock<(job: ExtractionJob) => Promise<EnqueueOutcome>>;
  /** Marks a run's job as failed for good, as BullMQ would after a stall. */
  failRun(run: RunRef, reason: string): void;
  /** Forgets every job, as if Redis had been flushed. */
  lose(): void;
}

export function createFakeExtractionQueue(): FakeExtractionQueue {
  const jobs: ExtractionJob[] = [];
  const queued = new Set<string>();
  const failures = new Map<string, string>();
  const key = (run: RunRef): string => `${run.scriptId}_${run.runId}`;

  const enqueue = vi.fn(async (job: ExtractionJob): Promise<EnqueueOutcome> => {
    if (queued.has(key(job))) {
      return 'already_queued';
    }
    queued.add(key(job));
    jobs.push(job);
    return 'added';
  });

  return {
    jobs,
    enqueue,
    async failureOf(run: RunRef): Promise<string | null> {
      return failures.get(key(run)) ?? null;
    },
    failRun(run: RunRef, reason: string): void {
      failures.set(key(run), reason);
    },
    lose(): void {
      queued.clear();
    },
  };
}

/** A clock that only moves when told to. */
export interface FakeClock extends Clock {
  advance(ms: number): void;
}

export function createFakeClock(start = new Date('2026-11-03T10:00:00.000Z')): FakeClock {
  let current = start.getTime();

  return {
    now: () => new Date(current),
    advance(ms: number): void {
      current += ms;
    },
  };
}

export interface FakeRedisOptions {
  /** Override the reply to `PING`; reject to simulate an outage. */
  ping?: () => Promise<string>;
  /** ioredis reports `'ready'` once connected; `'wait'` makes the probe connect. */
  status?: string;
}

/** Minimal ioredis surface used by `buildApp()` and the health probe. */
export function createFakeRedis(options: FakeRedisOptions = {}): Redis {
  const fake = {
    status: options.status ?? 'ready',
    on: vi.fn().mockReturnThis(),
    ping: options.ping ?? vi.fn(async () => 'PONG'),
    connect: vi.fn(async () => undefined),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
  };

  return fake as unknown as Redis;
}

/** Records outgoing e-mail instead of sending it; `failNext()` simulates an SMTP outage. */
export interface FakeEmailSender extends EmailSender {
  sent: EmailMessage[];
  failNext(): void;
}

export function createFakeEmailSender(): FakeEmailSender {
  const sent: EmailMessage[] = [];
  let failing = false;

  return {
    sent,
    async send(message: EmailMessage): Promise<void> {
      if (failing) {
        failing = false;
        throw new Error('SMTP server unreachable');
      }
      sent.push(message);
    },
    failNext(): void {
      failing = true;
    },
  };
}

/** The token at the end of the link in an invitation e-mail. */
export function invitationTokenFrom(message: EmailMessage | undefined): string {
  const match = /\/invitations\/([A-Za-z0-9_-]+)/.exec(message?.text ?? '');
  if (match?.[1] === undefined) {
    throw new Error('the e-mail carries no invitation link');
  }
  return match[1];
}

/** The voices of the stand-in speech service. */
export const FAKE_VOICES = [
  'piper:ro-alina',
  'piper:ro-emil',
  'mms:ro',
  'azure:ro-RO-AlinaNeural',
  'azure:ro-RO-EmilNeural',
] as const;

/** A fixed voice list; `failNext()` simulates the speech service being down. */
export interface FakeVoiceCatalog extends VoiceCatalog {
  failNext(): void;
}

export function createFakeVoiceCatalog(): FakeVoiceCatalog {
  let failing = false;

  return {
    async has(voiceId: string): Promise<boolean> {
      if (failing) {
        failing = false;
        throw new TtsServiceError('TTS service is unreachable', 503);
      }
      return (FAKE_VOICES as readonly string[]).includes(voiceId);
    },
    failNext(): void {
      failing = true;
    },
  };
}

/** Records previews and fails on demand; Azure bills the text plus the escaped characters. */
export interface FakeSpeech extends SpeechPort {
  previews: { text: string; voiceId: string }[];
  /** Characters the next preview is billed, instead of the text's length. */
  billNext(characters: number): void;
  failNext(kind: 'busy' | 'unavailable' | 'failed'): void;
}

/** An audio store over a map, with the keys it is asked to prune. */
export interface FakeAudioStore extends AudioStore {
  files: Map<string, Buffer>;
}

export function createFakeAudioStore(): FakeAudioStore {
  const files = new Map<string, Buffer>();

  return {
    files,
    async read(key) {
      return files.get(key) ?? null;
    },
    async prune(keep) {
      let removed = 0;
      for (const key of [...files.keys()]) {
        if (!keep.includes(key)) {
          files.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
  };
}

export function createFakeSpeech(): FakeSpeech {
  const previews: { text: string; voiceId: string }[] = [];
  let billed: number | null = null;
  let failure: 'busy' | 'unavailable' | 'failed' | null = null;

  return {
    previews,
    billNext(characters) {
      billed = characters;
    },
    failNext(kind) {
      failure = kind;
    },
    async store(text) {
      return { key: `key-${text.length}`, stored: true, billedCharacters: text.length };
    },
    async preview(text, voiceId): Promise<PreviewSpeech> {
      if (failure !== null) {
        const kind = failure;
        failure = null;
        throw new SpeechError(kind, `speech is ${kind}`);
      }
      previews.push({ text, voiceId });
      const billedCharacters = billed ?? text.length;
      billed = null;
      return { audio: Buffer.from('RIFF'), contentType: 'audio/wav', billedCharacters };
    },
  };
}

/** Like `FakeExtractionQueue`, for synthesis runs. */
export interface FakeSynthesisQueue extends SynthesisQueue {
  runs: RunRef[];
  enqueue: Mock<(run: RunRef) => Promise<SynthesisEnqueueOutcome>>;
  failRun(run: RunRef, reason: string): void;
  lose(): void;
}

export function createFakeSynthesisQueue(): FakeSynthesisQueue {
  const runs: RunRef[] = [];
  const queued = new Set<string>();
  const failures = new Map<string, string>();
  const key = (run: RunRef): string => `${run.scriptId}_${run.runId}`;

  const enqueue = vi.fn(async (run: RunRef): Promise<SynthesisEnqueueOutcome> => {
    if (queued.has(key(run))) {
      return 'already_queued';
    }
    queued.add(key(run));
    runs.push(run);
    return 'added';
  });

  return {
    runs,
    enqueue,
    async failureOf(run) {
      return failures.get(key(run)) ?? null;
    },
    failRun(run, reason) {
      failures.set(key(run), reason);
    },
    lose() {
      queued.clear();
    },
  };
}
