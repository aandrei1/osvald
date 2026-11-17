/**
 * Which speech account a workspace's synthesis is billed to.
 *
 * Today there is one account for everybody, with its key in the TTS service's
 * environment. The port exists so a workspace can later bring its own key (or
 * plan) without the flow, the ledger or the job changing: they only see ids.
 */
export interface SpeechAccountResolver {
  accountFor(workspaceId: string): Promise<string>;
}
