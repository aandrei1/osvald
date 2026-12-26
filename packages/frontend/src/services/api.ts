import {
  acceptInvitationResponseSchema,
  apiErrorSchema,
  authResponseSchema,
  characterListResponseSchema,
  lineNoteListResponseSchema,
  lineSchema,
  characterSchema,
  healthResponseSchema,
  invitationListResponseSchema,
  invitationPreviewSchema,
  invitationSentResponseSchema,
  meResponseSchema,
  noContentSchema,
  registerBodySchema,
  saveLineNoteResponseSchema,
  scriptDetailSchema,
  lossSummarySchema,
  scriptListResponseSchema,
  stageChangedResponseSchema,
  synthesisEstimateSchema,
  ttsVoicesResponseSchema,
  workspaceListResponseSchema,
  workspaceMemberListResponseSchema,
  workspaceSummarySchema,
  type AcceptInvitationResponse,
  type AuthResponse,
  type Character,
  type CharacterListResponse,
  type ExpectedStage,
  type Gender,
  type HealthResponse,
  type InvitationListResponse,
  type InvitationPreview,
  type InvitationSentResponse,
  type Line,
  type LineNoteContent,
  type LineNoteListResponse,
  type LoginBody,
  type MeResponse,
  type RegisterBody,
  type SaveLineNoteResponse,
  type ScriptDetail,
  type ScriptStage,
  type ScriptListResponse,
  type SynthesisEstimate,
  type SynthesizeSpeechBody,
  type TtsVoicesResponse,
  type UpdateCharacterBody,
  type CastVoiceBody,
  type ReviseLineBody,
  type LossSummary,
  type StageChangedResponse,
  type WorkspaceListResponse,
  type WorkspaceMemberListResponse,
  type WorkspaceSummary,
  type ZodType,
} from '@osvald/shared';

/**
 * Typed API client.
 *
 * Every call declares the shared Zod schema it expects, so responses are
 * validated at runtime with the exact same contract the backend validated
 * against — a drifted response fails loudly instead of poisoning the UI.
 */

const DEFAULT_BASE_URL = 'http://localhost:3000';

/** Backend base URL, without a trailing slash. */
export const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL ?? DEFAULT_BASE_URL).replace(
  /\/+$/,
  '',
);

export class ApiError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(message: string, status: number, details: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** JSON request body. */
  body?: unknown;
  /** Multipart body — takes precedence over `body`. */
  formData?: FormData;
  /** Bearer token; falls back to the registered provider when omitted. */
  token?: string | null;
  /** Set for the auth endpoints themselves, which must not send a token. */
  anonymous?: boolean;
  signal?: AbortSignal;
}

/*
 * The token is supplied by a callback rather than imported from the auth store,
 * so this module stays free of store imports — the store imports the client,
 * and the reverse would be a cycle.
 */
type TokenProvider = () => string | null;

let tokenProvider: TokenProvider = () => null;
let onUnauthorized: (() => void) | null = null;

export function setAuthTokenProvider(provider: TokenProvider): void {
  tokenProvider = provider;
}

/** Called when the API rejects a token, so the app can sign the user out. */
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

/** Per-attempt budget for JSON calls. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Speech synthesis can legitimately take longer than a JSON call. */
const BLOB_TIMEOUT_MS = 60_000;
/** Extra attempts after the first, GET only. */
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 300;
/** Gateway-style failures that usually clear up on their own. */
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

interface FetchPolicyInit extends RequestInit {
  timeoutMs: number;
}

function sleep(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * `fetch` with a per-attempt timeout and, for GET only, retry with exponential
 * backoff on network failures and gateway errors.
 *
 * Non-GET calls are never retried: a POST that reached the server but lost its
 * response would otherwise run twice. A caller abort is final in every case —
 * it is neither retried nor reported as a timeout.
 */
async function fetchWithPolicy(url: string, init: FetchPolicyInit): Promise<Response> {
  const { timeoutMs, signal: callerSignal, ...rest } = init;
  const retries = (rest.method ?? 'GET') === 'GET' ? MAX_RETRIES : 0;

  for (let attempt = 0; ; attempt += 1) {
    // Not `AbortSignal.timeout`/`any`: older WebViews (Safari < 17.4) lack them.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const forwardAbort = (): void => {
      controller.abort(callerSignal?.reason);
    };
    if (callerSignal?.aborted === true) {
      forwardAbort();
    } else {
      callerSignal?.addEventListener('abort', forwardAbort, { once: true });
    }
    const canRetry = attempt < retries;

    try {
      const response = await fetch(url, { ...rest, signal: controller.signal });

      if (canRetry && RETRYABLE_STATUSES.has(response.status)) {
        await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt, callerSignal);
        continue;
      }

      return response;
    } catch (error) {
      if (callerSignal?.aborted === true) {
        throw error;
      }

      if (canRetry) {
        await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt, callerSignal);
        continue;
      }

      if (timedOut) {
        throw new ApiError('The request timed out', 0);
      }

      throw error;
    } finally {
      // The budget covers waiting for the response headers, not reading the body.
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', forwardAbort);
    }
  }
}

export async function request<T>(
  path: string,
  schema: ZodType<T>,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined;

  if (options.formData !== undefined) {
    // Never set content-type manually: the browser adds the multipart boundary.
    body = options.formData;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const token = options.anonymous === true ? null : (options.token ?? tokenProvider());

  if (token !== null && token.length > 0) {
    headers.authorization = `Bearer ${token}`;
  }

  const response = await fetchWithPolicy(`${apiBaseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
    signal: options.signal,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  // 204 carries no body, so parsing it would throw.
  const payload: unknown = response.status === 204 ? null : await response.json().catch(() => null);

  if (!response.ok) {
    if (response.status === 401 && options.anonymous !== true) {
      // The stored token is gone or expired; let the app react once, centrally.
      onUnauthorized?.();
    }

    const parsedError = apiErrorSchema.safeParse(payload);
    throw new ApiError(
      parsedError.success ? parsedError.data.message : `Request failed (HTTP ${response.status})`,
      response.status,
      parsedError.success ? parsedError.data.details : payload,
    );
  }

  return schema.parse(payload);
}

/**
 * Same contract as `request`, for endpoints that answer with bytes.
 *
 * Synthesised speech is the only one today. It cannot go through `request`,
 * which parses every response as JSON — but the auth header, the 401 handling
 * and the error shape all have to behave identically, so the differences are
 * kept to the response handling alone.
 */
export async function requestBlob(path: string, options: RequestOptions = {}): Promise<Blob> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;

  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const token = options.anonymous === true ? null : (options.token ?? tokenProvider());

  if (token !== null && token.length > 0) {
    headers.authorization = `Bearer ${token}`;
  }

  const response = await fetchWithPolicy(`${apiBaseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
    signal: options.signal,
    timeoutMs: BLOB_TIMEOUT_MS,
  });

  if (!response.ok) {
    if (response.status === 401 && options.anonymous !== true) {
      onUnauthorized?.();
    }

    // The failure body is JSON even though the success body is not.
    const payload: unknown = await response.json().catch(() => null);
    const parsedError = apiErrorSchema.safeParse(payload);

    throw new ApiError(
      parsedError.success ? parsedError.data.message : `Request failed (HTTP ${response.status})`,
      response.status,
      parsedError.success ? parsedError.data.details : payload,
    );
  }

  return response.blob();
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }

  const serialised = search.toString();
  return serialised.length > 0 ? `?${serialised}` : '';
}

export interface UploadScriptInput {
  /** The workspace the script goes into; only its editor may upload. */
  workspaceId: string;
  file: File;
  title?: string;
  author?: string;
}

export const api = {
  /** `GET /health` — called on app load; needs no token. */
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return request('/health', healthResponseSchema, { signal, anonymous: true });
  },

  /** One workspace's library. */
  listScripts(
    params: { workspaceId: string; limit?: number; offset?: number },
    signal?: AbortSignal,
  ): Promise<ScriptListResponse> {
    return request(`/scripts${query(params)}`, scriptListResponseSchema, { signal });
  },

  getScript(id: string, signal?: AbortSignal): Promise<ScriptDetail> {
    return request(`/scripts/${encodeURIComponent(id)}`, scriptDetailSchema, { signal });
  },

  getScriptCharacters(id: string, signal?: AbortSignal): Promise<CharacterListResponse> {
    return request(`/scripts/${encodeURIComponent(id)}/characters`, characterListResponseSchema, {
      signal,
    });
  },

  /** Starts the import: the script comes back in `extracting`. */
  uploadScript(input: UploadScriptInput): Promise<StageChangedResponse> {
    const formData = new FormData();
    formData.append('file', input.file);

    if (input.title !== undefined) {
      formData.append('title', input.title);
    }
    if (input.author !== undefined) {
      formData.append('author', input.author);
    }

    return request(
      `/scripts/upload${query({ workspaceId: input.workspaceId })}`,
      stageChangedResponseSchema,
      { method: 'POST', formData },
    );
  },

  /** What a reparse would replace, shown before the editor confirms. */
  previewReparse(id: string): Promise<LossSummary> {
    return request(`/scripts/${encodeURIComponent(id)}/reparse-preview`, lossSummarySchema);
  },

  /** Extracts the stored PDF again, under a new run. */
  reparseScript(id: string, expectedStage: ScriptStage): Promise<StageChangedResponse> {
    return request(`/scripts/${encodeURIComponent(id)}/reparse`, stageChangedResponseSchema, {
      method: 'POST',
      body: { expectedStage } satisfies ExpectedStage,
    });
  },

  /** What generating the audio would spend, against what is left of this month's budget. Editor only. */
  getSynthesisEstimate(id: string): Promise<SynthesisEstimate> {
    return request(
      `/scripts/${encodeURIComponent(id)}/synthesis-estimate`,
      synthesisEstimateSchema,
    );
  },

  /** Starts generating the Azure-voiced lines' audio in the background. */
  submitSynthesis(id: string, expectedStage: ScriptStage): Promise<StageChangedResponse> {
    return request(`/scripts/${encodeURIComponent(id)}/synthesis`, stageChangedResponseSchema, {
      method: 'POST',
      body: { expectedStage } satisfies ExpectedStage,
    });
  },

  /** Stops generating; the audio already made is kept. */
  stopSynthesis(id: string, expectedStage: ScriptStage): Promise<StageChangedResponse> {
    return request(
      `/scripts/${encodeURIComponent(id)}/synthesis/stop`,
      stageChangedResponseSchema,
      { method: 'POST', body: { expectedStage } satisfies ExpectedStage },
    );
  },

  /** Continues a synthesis that paused because the month's budget ran out. */
  resumeSynthesis(id: string, expectedStage: ScriptStage): Promise<StageChangedResponse> {
    return request(
      `/scripts/${encodeURIComponent(id)}/synthesis/resume`,
      stageChangedResponseSchema,
      { method: 'POST', body: { expectedStage } satisfies ExpectedStage },
    );
  },

  /** The stored audio of one line (WAV). 404 when it has none or it went stale. */
  lineAudio(scriptId: string, lineId: string, signal?: AbortSignal): Promise<Blob> {
    return requestBlob(
      `/scripts/${encodeURIComponent(scriptId)}/lines/${encodeURIComponent(lineId)}/audio`,
      { signal },
    );
  },

  /** What deleting would remove, shown before the editor confirms. */
  previewDelete(id: string): Promise<LossSummary> {
    return request(`/scripts/${encodeURIComponent(id)}/delete-preview`, lossSummarySchema);
  },

  /** Marks the gender `manual`, so a reparse keeps it. */
  setCharacterGender(
    scriptId: string,
    characterId: string,
    gender: Gender,
    expectedStage: ScriptStage,
  ): Promise<Character> {
    return request(
      `/scripts/${encodeURIComponent(scriptId)}/characters/${encodeURIComponent(characterId)}`,
      characterSchema,
      { method: 'PATCH', body: { gender, expectedStage } satisfies UpdateCharacterBody },
    );
  },

  /** Casts the role with a voice from `listTtsVoices`; `null` clears it. */
  castVoice(
    scriptId: string,
    characterId: string,
    voiceId: string | null,
    expectedStage: ScriptStage,
  ): Promise<Character> {
    return request(
      `/scripts/${encodeURIComponent(scriptId)}/characters/${encodeURIComponent(characterId)}/voice`,
      characterSchema,
      { method: 'PUT', body: { voiceId, expectedStage } satisfies CastVoiceBody },
    );
  },

  /** Saves the editor's text for a line; the server keeps the extracted text beside it. */
  reviseLine(
    scriptId: string,
    lineId: string,
    text: string,
    expectedStage: ScriptStage,
  ): Promise<Line> {
    return request(
      `/scripts/${encodeURIComponent(scriptId)}/lines/${encodeURIComponent(lineId)}`,
      lineSchema,
      { method: 'PATCH', body: { text, expectedStage } satisfies ReviseLineBody },
    );
  },

  /** The signed-in actor's own notes on a script. */
  listLineNotes(scriptId: string): Promise<LineNoteListResponse> {
    return request(`/scripts/${encodeURIComponent(scriptId)}/notes`, lineNoteListResponseSchema);
  },

  /** Replaces the actor's note on a line; with every field `null` it is deleted. */
  saveLineNote(
    scriptId: string,
    lineId: string,
    content: LineNoteContent,
  ): Promise<SaveLineNoteResponse> {
    return request(
      `/scripts/${encodeURIComponent(scriptId)}/lines/${encodeURIComponent(lineId)}/note`,
      saveLineNoteResponseSchema,
      { method: 'PUT', body: content },
    );
  },

  deleteScript(id: string, expectedStage: ScriptStage): Promise<null> {
    return request(
      `/scripts/${encodeURIComponent(id)}${query({ expectedStage })}`,
      noContentSchema,
      { method: 'DELETE' },
    );
  },

  login(body: LoginBody): Promise<AuthResponse> {
    return request('/auth/login', authResponseSchema, {
      method: 'POST',
      body,
      anonymous: true,
    });
  },

  register(body: RegisterBody): Promise<AuthResponse> {
    // Fail fast on obviously invalid input before hitting the API.
    return request('/auth/register', authResponseSchema, {
      method: 'POST',
      body: registerBodySchema.parse(body),
      anonymous: true,
    });
  },

  me(token?: string): Promise<MeResponse> {
    return request('/auth/me', meResponseSchema, { token });
  },

  /** The caller's workspaces, with their role in each. */
  listWorkspaces(signal?: AbortSignal): Promise<WorkspaceListResponse> {
    return request('/workspaces', workspaceListResponseSchema, { signal });
  },

  createWorkspace(name: string): Promise<WorkspaceSummary> {
    return request('/workspaces', workspaceSummarySchema, { method: 'POST', body: { name } });
  },

  renameWorkspace(id: string, name: string): Promise<WorkspaceSummary> {
    return request(`/workspaces/${encodeURIComponent(id)}`, workspaceSummarySchema, {
      method: 'PATCH',
      body: { name },
    });
  },

  listMembers(workspaceId: string): Promise<WorkspaceMemberListResponse> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/members`,
      workspaceMemberListResponseSchema,
    );
  },

  removeMember(workspaceId: string, userId: string): Promise<null> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      noContentSchema,
      { method: 'DELETE' },
    );
  },

  /** Hands the editor role to `userId`; the caller becomes a member. */
  transferEditor(workspaceId: string, userId: string): Promise<WorkspaceMemberListResponse> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/editor`,
      workspaceMemberListResponseSchema,
      { method: 'POST', body: { userId } },
    );
  },

  listInvitations(workspaceId: string): Promise<InvitationListResponse> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
      invitationListResponseSchema,
    );
  },

  invite(workspaceId: string, email: string): Promise<InvitationSentResponse> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
      invitationSentResponseSchema,
      { method: 'POST', body: { email } },
    );
  },

  /** A fresh link for an open invitation; the old one stops working. */
  resendInvitation(workspaceId: string, invitationId: string): Promise<InvitationSentResponse> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}/resend`,
      invitationSentResponseSchema,
      { method: 'POST' },
    );
  },

  revokeInvitation(workspaceId: string, invitationId: string): Promise<null> {
    return request(
      `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
      noContentSchema,
      { method: 'DELETE' },
    );
  },

  /** What an invitation link is for; needs no account. */
  previewInvitation(token: string): Promise<InvitationPreview> {
    return request(`/invitations/${encodeURIComponent(token)}`, invitationPreviewSchema, {
      anonymous: true,
    });
  },

  acceptInvitation(token: string): Promise<AcceptInvitationResponse> {
    return request(
      `/invitations/${encodeURIComponent(token)}/accept`,
      acceptInvitationResponseSchema,
      { method: 'POST' },
    );
  },

  /** `GET /tts/voices` — the voices the server can synthesise. */
  listTtsVoices(signal?: AbortSignal): Promise<TtsVoicesResponse> {
    return request('/tts/voices', ttsVoicesResponseSchema, { signal });
  },

  /** `POST /tts/speak` — one line of dialogue, rendered to audio. */
  speak(body: SynthesizeSpeechBody, signal?: AbortSignal): Promise<Blob> {
    return requestBlob('/tts/speak', { method: 'POST', body, signal });
  },
};

/** Turns anything thrown by the client into a string safe to render. */
export function toErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return `[${error.status}] ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unexpected error';
}
