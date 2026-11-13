/**
 * The voices an editor may cast a role with.
 *
 * Voice ids are `<provider>:<voice>` strings (see `ttsVoiceSchema` in
 * `@osvald/shared`), stable across restarts and across devices, which is what
 * lets a casting made on the server apply to every member's rehearsal. The
 * adapter asks the speech service; tests use a fixed list.
 */
export interface VoiceCatalog {
  /**
   * Whether the speech service currently offers `voiceId`. Throws when it
   * cannot be reached, so an outage is never mistaken for an unknown voice.
   */
  has(voiceId: string): Promise<boolean>;
}
