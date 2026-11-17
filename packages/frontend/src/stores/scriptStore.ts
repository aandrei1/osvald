import {
  isWorkStage,
  type Character,
  type Gender,
  type Line,
  type LossSummary,
  type Script,
  type ScriptDetail,
  type ScriptStage,
} from '@osvald/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { ApiError, api, toErrorMessage, type UploadScriptInput } from '@/services/api';

/**
 * The library of one workspace and the currently opened script.
 *
 * Extraction happens on a queue worker, so an upload returns before there is
 * anything to rehearse. `watchParsing()` exists for that gap: it polls the
 * script until it leaves its work stage (`extracting`), which is what lets the
 * UI show progress instead of an empty scene list.
 */

/** How often to re-check a script that is still being parsed. */
const POLL_INTERVAL_MS = 1_500;
/** Stop polling eventually, so a stuck worker cannot spin forever. */
const POLL_TIMEOUT_MS = 10 * 60 * 1000;

export const useScriptStore = defineStore('script', () => {
  const scripts = ref<Script[]>([]);
  const total = ref(0);
  const currentScript = ref<ScriptDetail | null>(null);

  const isLoading = ref(false);
  const isUploading = ref(false);
  const error = ref<string | null>(null);
  /** Ids currently being polled, so the UI can show a parsing indicator. */
  const parsingIds = ref<string[]>([]);

  const isEmpty = computed(() => !isLoading.value && scripts.value.length === 0);

  /** Timers keyed by script id, so leaving a page can cancel its poll. */
  const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Bumped by every list request, so a slow answer for another workspace is dropped. */
  let listRequest = 0;

  async function fetchScripts(workspaceId: string): Promise<void> {
    const request = (listRequest += 1);
    isLoading.value = true;
    error.value = null;

    try {
      const response = await api.listScripts({ workspaceId });
      if (request !== listRequest) {
        return;
      }
      scripts.value = response.items;
      total.value = response.total;

      // Resume watching anything the server still reports as unfinished — for
      // instance after a page reload during a long parse.
      for (const script of response.items) {
        if (isWorkStage(script.stage)) {
          watchParsing(script.id);
        }
      }
    } catch (caught) {
      if (request === listRequest) {
        error.value = toErrorMessage(caught);
      }
    } finally {
      if (request === listRequest) {
        isLoading.value = false;
      }
    }
  }

  async function fetchScriptDetail(id: string, options: { force?: boolean } = {}): Promise<void> {
    if (!options.force && currentScript.value?.id === id) {
      return;
    }

    isLoading.value = true;
    error.value = null;

    try {
      currentScript.value = await api.getScript(id);
    } catch (caught) {
      currentScript.value = null;
      error.value = toErrorMessage(caught);
    } finally {
      isLoading.value = false;
    }
  }

  /** Replaces a script in the list, and in `currentScript` when it is open. */
  function mergeScript(updated: Script): void {
    const index = scripts.value.findIndex((script) => script.id === updated.id);

    if (index >= 0) {
      scripts.value = scripts.value.with(index, updated);
    } else {
      scripts.value = [updated, ...scripts.value];
      total.value += 1;
    }

    if (currentScript.value?.id === updated.id) {
      currentScript.value = { ...currentScript.value, ...updated };
    }
  }

  /** The stage this client last saw for a script, which the commands send back as `expectedStage`. */
  function seenStage(id: string): ScriptStage | null {
    if (currentScript.value?.id === id) {
      return currentScript.value.stage;
    }
    return scripts.value.find((script) => script.id === id)?.stage ?? null;
  }

  /**
   * Runs one command with the stage this client saw. A 409 means the script moved
   * on (another device, a worker): the script is re-read and the user is told to
   * look again before repeating the action. Returns `false` on any failure.
   */
  async function command(
    id: string,
    run: (expectedStage: ScriptStage) => Promise<void>,
  ): Promise<boolean> {
    const expectedStage = seenStage(id);
    if (expectedStage === null) {
      error.value = 'This script is not loaded. Reload it and try again.';
      return false;
    }

    error.value = null;

    try {
      await run(expectedStage);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        await reloadAfterConflict(id);
      } else {
        error.value = toErrorMessage(caught);
      }
      return false;
    }
  }

  /** Re-reads a script whose stage no longer matched, then explains why the action did not run. */
  async function reloadAfterConflict(id: string): Promise<void> {
    try {
      const detail = await api.getScript(id);
      mergeScript(detail);
      if (currentScript.value?.id === id) {
        currentScript.value = detail;
      }
      if (isWorkStage(detail.stage)) {
        watchParsing(id);
      }
      error.value = 'This script changed in the meantime and was reloaded. Check it and try again.';
    } catch (caught) {
      // Deleted elsewhere, or the connection dropped: say so instead of keeping a stale screen.
      error.value = toErrorMessage(caught);
    }
  }

  /**
   * Polls one script until parsing finishes.
   *
   * The detail endpoint is used rather than the list so that the open script's
   * scenes and characters arrive in the same response that reports `in_review` —
   * otherwise the UI would flip to "ready" a moment before it has lines.
   */
  function watchParsing(id: string): void {
    if (pollTimers.has(id)) {
      return;
    }

    if (!parsingIds.value.includes(id)) {
      parsingIds.value = [...parsingIds.value, id];
    }

    const startedAt = Date.now();

    const stop = (): void => {
      const timer = pollTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      pollTimers.delete(id);
      parsingIds.value = parsingIds.value.filter((pending) => pending !== id);
    };

    const check = async (): Promise<void> => {
      try {
        const detail = await api.getScript(id);
        mergeScript(detail);

        if (currentScript.value?.id === id) {
          currentScript.value = detail;
        }

        if (!isWorkStage(detail.stage)) {
          stop();
          return;
        }
      } catch (caught) {
        // A transient failure should not abandon the watch; a timeout ends it.
        error.value = toErrorMessage(caught);
      }

      if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
        stop();
        error.value = 'Parsing is taking unusually long — check that the queue worker is running.';
        return;
      }

      pollTimers.set(
        id,
        setTimeout(() => void check(), POLL_INTERVAL_MS),
      );
    };

    pollTimers.set(
      id,
      setTimeout(() => void check(), POLL_INTERVAL_MS),
    );
  }

  /** Stops every poll. Call when signing out. */
  function stopWatching(): void {
    for (const timer of pollTimers.values()) {
      clearTimeout(timer);
    }
    pollTimers.clear();
    parsingIds.value = [];
  }

  /** Uploads a PDF, then watches it through the parsing pipeline. */
  async function uploadScript(input: UploadScriptInput): Promise<Script | null> {
    isUploading.value = true;
    error.value = null;

    try {
      const response = await api.uploadScript(input);
      mergeScript(response.script);
      watchParsing(response.script.id);
      return response.script;
    } catch (caught) {
      error.value = toErrorMessage(caught);
      return null;
    } finally {
      isUploading.value = false;
    }
  }

  /**
   * What a reparse or a delete would throw away, for the confirmation dialog.
   * `null` when the summary could not be loaded (the error is set).
   */
  async function previewLoss(
    id: string,
    action: 'reparse' | 'delete',
  ): Promise<LossSummary | null> {
    error.value = null;

    try {
      return action === 'reparse' ? await api.previewReparse(id) : await api.previewDelete(id);
    } catch (caught) {
      error.value = toErrorMessage(caught);
      return null;
    }
  }

  /** Extracts the stored PDF again, e.g. after a failure. Confirm with `previewLoss` first. */
  async function reparseScript(id: string): Promise<boolean> {
    return command(id, async (expectedStage) => {
      const response = await api.reparseScript(id, expectedStage);
      mergeScript(response.script);
      watchParsing(id);
    });
  }

  /** Corrects a role's gender in the open script. */
  async function setCharacterGender(characterId: string, gender: Gender): Promise<boolean> {
    const script = currentScript.value;
    if (script === null) {
      return false;
    }

    return command(script.id, async (expectedStage) => {
      const updated = await api.setCharacterGender(script.id, characterId, gender, expectedStage);
      mergeCharacter(script.id, updated);
    });
  }

  /** Swaps one character of the open script for the server's version. */
  function mergeCharacter(scriptId: string, updated: Character): void {
    if (currentScript.value?.id !== scriptId) {
      return;
    }

    currentScript.value = {
      ...currentScript.value,
      characters: currentScript.value.characters.map((character) =>
        character.id === updated.id ? updated : character,
      ),
    };
  }

  /**
   * Casts a role with a server voice (`null` clears it). A new voice makes the
   * role's generated audio stale on the server, so a ready script is re-read to
   * pick up the line states.
   */
  async function castVoice(characterId: string, voiceId: string | null): Promise<boolean> {
    const script = currentScript.value;
    if (script === null) {
      return false;
    }

    return command(script.id, async (expectedStage) => {
      const previous = script.characters.find((character) => character.id === characterId);
      const updated = await api.castVoice(script.id, characterId, voiceId, expectedStage);
      mergeCharacter(script.id, updated);

      if (
        previous !== undefined &&
        previous.voiceId !== updated.voiceId &&
        expectedStage === 'ready'
      ) {
        await refreshCurrentScript();
      }
    });
  }

  /** Saves the editor's text for a line of the open script. */
  async function reviseLine(lineId: string, text: string): Promise<boolean> {
    const script = currentScript.value;
    if (script === null) {
      return false;
    }

    return command(script.id, async (expectedStage) => {
      const updated = await api.reviseLine(script.id, lineId, text, expectedStage);

      if (currentScript.value?.id === script.id) {
        currentScript.value = {
          ...currentScript.value,
          scenes: currentScript.value.scenes.map((scene) =>
            scene.id === updated.sceneId
              ? {
                  ...scene,
                  lines: scene.lines.map((line: Line) => (line.id === updated.id ? updated : line)),
                }
              : scene,
          ),
        };
      }
    });
  }

  async function deleteScript(id: string): Promise<boolean> {
    return command(id, async (expectedStage) => {
      await api.deleteScript(id, expectedStage);

      scripts.value = scripts.value.filter((script) => script.id !== id);
      total.value = Math.max(total.value - 1, 0);

      if (currentScript.value?.id === id) {
        currentScript.value = null;
      }
    });
  }

  /** Re-reads the open script. */
  async function refreshCurrentScript(): Promise<void> {
    const id = currentScript.value?.id;
    if (id === undefined) {
      return;
    }
    await fetchScriptDetail(id, { force: true });
  }

  function clear(): void {
    listRequest += 1;
    isLoading.value = false;
    stopWatching();
    scripts.value = [];
    total.value = 0;
    currentScript.value = null;
    error.value = null;
  }

  /*
   * TODO(scripts):
   *   - renameScript()
   *   - offline cache of parsed scripts (Capacitor Filesystem + a local index)
   *   - replace polling with a server-sent event stream carrying the job's
   *     BullMQ progress, so the UI can show a percentage instead of a spinner
   */

  return {
    scripts,
    total,
    currentScript,
    isLoading,
    isUploading,
    error,
    parsingIds,
    isEmpty,
    fetchScripts,
    fetchScriptDetail,
    uploadScript,
    previewLoss,
    reparseScript,
    setCharacterGender,
    castVoice,
    reviseLine,
    deleteScript,
    refreshCurrentScript,
    watchParsing,
    stopWatching,
    clear,
  };
});
