/**
 * Whether a melt quote can no longer be paid as it stands. `expiry` is in unix
 * seconds and is the first moment it is gone, as coco has it: it refuses to
 * prepare one (a 0 included). A quote with no expiry never goes.
 *
 * The one rule: the machine re-quotes by it, the timeline and the countdown
 * read it, and so does the Pay button's label.
 */
export function isMeltQuoteExpired(
  expiry: number | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return expiry != null && expiry * 1000 <= nowMs;
}
