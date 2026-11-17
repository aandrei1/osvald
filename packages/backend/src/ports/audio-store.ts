/** The permanent store of rendered lines, keyed by `hash(voiceId + exact text)`. */
export interface AudioStore {
  /** The WAV under `key`, or null when nothing is stored there. */
  read(key: string): Promise<Buffer | null>;
  /** Deletes what `keep` does not list (the service spares very recent files). Returns how many went. */
  prune(keep: readonly string[]): Promise<number>;
}
