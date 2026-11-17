/** Characters held against an account's monthly budget until the call settles. */
export interface Reservation {
  accountId: string;
  /** The UTC month the characters were counted in, `YYYY-MM`. */
  period: string;
  characters: number;
}

export type ReserveOutcome =
  { granted: true; reservation: Reservation } | { granted: false; remaining: number };

export interface BudgetStatus {
  period: string;
  budget: number;
  used: number;
  remaining: number;
}

/**
 * Counts billed characters per account and month, so the app stops before the
 * provider's free quota does. The count is ours: the provider's portal is the
 * truth, and the two are compared by hand (step 4.8 of the plan).
 *
 * A call reserves its characters first (atomically, so concurrent calls can
 * never pass the budget together), then either `settle`s to what the provider
 * really billed or `release`s when nothing was billed.
 */
export interface UsageLedger {
  reserve(accountId: string, characters: number): Promise<ReserveOutcome>;
  /** Gives the characters back: the call failed, or the audio was already stored. */
  release(reservation: Reservation): Promise<void>;
  /**
   * Replaces the reserved amount with what the provider billed (it counts
   * escaped XML, so it is usually a few characters above the text's length).
   * May go slightly over budget: the characters are already spent.
   */
  settle(reservation: Reservation, billedCharacters: number): Promise<void>;
  status(accountId: string): Promise<BudgetStatus>;
}
