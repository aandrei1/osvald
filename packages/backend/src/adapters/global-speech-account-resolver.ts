import type { SpeechAccountResolver } from '../ports/speech-account.js';

/** The id of the one account every workspace shares. */
export const GLOBAL_SPEECH_ACCOUNT = 'global';

// TODO: [Conturi Azure] Resolve a per-workspace account (own key and quota) when workspaces can bring their own.
export const globalSpeechAccountResolver: SpeechAccountResolver = {
  accountFor: async () => GLOBAL_SPEECH_ACCOUNT,
};
