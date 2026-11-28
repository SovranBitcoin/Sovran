// ---------------------------------------------------------------------------
// The notes a payment can use
//
// `WalletContext.proofAmounts` is the ACTIVE unit's view and follows the unit
// switcher. A payment is in one unit from its first screen to its debit, so it
// reads its own unit's notes here: switching the active unit part-way cannot
// change which notes an amount is checked against.
// ---------------------------------------------------------------------------

import type { WalletContext } from './types';

const NONE: number[] = [];

/**
 * Amounts of the notes of `unit` held at `mintUrl`, smallest first. The array
 * is the context's own, so it keeps its identity between wallet updates.
 * A host that publishes no per-unit view is read as single-unit.
 */
export function heldNotes(
  walletCtx: WalletContext | null | undefined,
  mintUrl: string | null | undefined,
  unit: string,
): number[] {
  if (!walletCtx || !mintUrl) return NONE;
  const byUnit = walletCtx.proofAmountsByUnit;
  if (byUnit) return byUnit[unit.toLowerCase()]?.[mintUrl] ?? NONE;
  return walletCtx.proofAmounts[mintUrl] ?? NONE;
}

/** Whether the notes at `mintUrl` could not be read: unknown, which is not none. */
export function notesUnavailableAt(
  walletCtx: WalletContext | null | undefined,
  mintUrl: string | null | undefined,
): boolean {
  return !!mintUrl && (walletCtx?.notesUnavailable?.includes(mintUrl) ?? false);
}
