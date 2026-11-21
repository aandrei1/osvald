import {
  isMeteredVoice,
  type Line,
  type ScriptDetail,
  type SynthesisEstimate,
} from '@osvald/shared';

/**
 * Generated audio, as the library and the script page present it.
 *
 * The script detail already carries every line's `audioState` and every role's
 * voice, so "how many lines still need audio" is derived here rather than asked
 * of the server. That is also what makes progress work without a progress
 * endpoint: each poll of the script re-counts what is left.
 */

/** Whether a line is read by an Azure voice, i.e. whether it can have stored audio at all. */
export function isAzureVoiced(line: Line, script: Pick<ScriptDetail, 'characters'>): boolean {
  if (line.type !== 'dialogue' || line.characterId === null) {
    return false;
  }

  const voiceId = script.characters.find((character) => character.id === line.characterId)?.voiceId;
  return voiceId !== undefined && voiceId !== null && isMeteredVoice(voiceId);
}

/** The Azure-voiced lines whose audio is missing or stale: what a submit would generate. */
export function linesNeedingAudio(script: Pick<ScriptDetail, 'characters' | 'scenes'>): Line[] {
  return script.scenes.flatMap((scene) =>
    scene.lines.filter((line) => line.audioState !== 'up_to_date' && isAzureVoiced(line, script)),
  );
}

/** What was seen when a run was first observed, to measure pace against. */
export interface SynthesisBaseline {
  at: number;
  remainingLines: number;
}

export interface SynthesisProgress {
  scriptId: string;
  totalLines: number;
  remainingLines: number;
  /** `null` until at least one line finished, since there is no pace to extrapolate yet. */
  etaSeconds: number | null;
}

/**
 * Seconds left at the pace seen so far, or `null` when nothing has finished.
 *
 * Measured from the first observation of the run, so a page opened mid-way
 * counts from there; the figure settles after a few lines.
 */
export function estimateSecondsLeft(
  baseline: SynthesisBaseline,
  now: number,
  remainingLines: number,
): number | null {
  const doneLines = baseline.remainingLines - remainingLines;
  const elapsedSeconds = (now - baseline.at) / 1000;

  if (doneLines <= 0 || elapsedSeconds <= 0) {
    return null;
  }

  return Math.ceil((elapsedSeconds / doneLines) * remainingLines);
}

/** "about 3 min", "about 40 s" — rounded, because the pace is only an estimate. */
export function formatDuration(seconds: number): string {
  if (seconds < 60) {
    return `about ${Math.max(Math.round(seconds / 5) * 5, 5)} s`;
  }
  return `about ${Math.round(seconds / 60)} min`;
}

/** The lines of the confirmation dialog shown before the editor submits. */
export function describeEstimate(estimate: SynthesisEstimate): string[] {
  if (estimate.lineCount === 0) {
    return ['No line needs audio right now.'];
  }

  const messages = [
    `${estimate.lineCount} ${estimate.lineCount === 1 ? 'line' : 'lines'}, ` +
      `${estimate.characterCount.toLocaleString('en')} characters: ` +
      `${estimate.percentOfRemaining}% of the ` +
      `${estimate.remainingCharacters.toLocaleString('en')} characters left this month.`,
  ];

  if (!estimate.fitsBudget) {
    messages.push(
      'That is more than what is left, so generation will pause part-way. The lines done by then are kept.',
    );
  }

  return messages;
}
