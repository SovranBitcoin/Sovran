// `WalletContext.proofAmounts` is the ACTIVE unit's view and follows the unit
// switcher. A payment is in one unit from its first screen to its debit, so it
// reads its own unit's notes here.

import type { Manager } from '@cashu/coco-core';

import { getAvailableProofs, getMintKeysets } from './core/cocoInternals';
import type { WalletContext } from './types';

const NONE: number[] = [];

/**
 * Note amounts, smallest first, carrying each note's NUT-02 `input_fee_ppk` at
 * the same index (null where the keyset is not stored). A plain array has
 * none, and no fee is then assumed.
 */
export type HeldNotes = number[] & {
  readonly feesPpk?: readonly (number | null)[];
};

export function notesWithFees(
  amounts: number[],
  feesPpk: readonly (number | null)[],
): HeldNotes {
  // Not enumerable: the list still compares and serialises as its amounts.
  return Object.defineProperty(amounts, 'feesPpk', { value: feesPpk });
}

interface NoteProof {
  id: string;
  amount: { toString(): string };
  unit?: string;
  usedByOperationId?: string;
}

/** Proofs as each unit's notes. Among equal notes the costlier is listed first. */
export function groupNotesByUnit(
  proofs: readonly NoteProof[],
  keysets: readonly { id?: string; feePpk?: number }[],
): Record<string, HeldNotes> {
  const feeById = new Map(keysets.map((keyset) => [keyset.id, keyset.feePpk]));
  const byUnit: Record<string, { amount: number; fee: number | null }[]> = {};
  for (const proof of proofs) {
    if (proof.usedByOperationId != null) continue;
    (byUnit[(proof.unit || 'sat').toLowerCase()] ??= []).push({
      amount: Number(proof.amount.toString()),
      fee: feeById.get(proof.id) ?? null,
    });
  }
  return Object.fromEntries(
    Object.entries(byUnit).map(([unit, notes]) => {
      notes.sort(
        (a, b) =>
          a.amount - b.amount || (b.fee ?? Infinity) - (a.fee ?? Infinity),
      );
      return [
        unit,
        notesWithFees(
          notes.map((note) => note.amount),
          notes.map((note) => note.fee),
        ),
      ];
    }),
  );
}

/**
 * Every unit's notes a send can use at one mint. A failed keyset read leaves
 * the fees unknown; a failed note read throws, and is never "holds no notes".
 */
export async function readNotesByUnit(
  manager: Manager,
  mintUrl: string,
): Promise<Record<string, HeldNotes>> {
  const [proofs, keysets] = await Promise.all([
    getAvailableProofs(manager, mintUrl),
    getMintKeysets(manager, mintUrl).catch(() => []),
  ]);
  return groupNotesByUnit(proofs, keysets);
}

/**
 * The notes of `unit` held at `mintUrl`: the context's own array, so it keeps
 * its identity. A host with no per-unit view is read as single-unit.
 */
export function heldNotes(
  walletCtx: WalletContext | null | undefined,
  mintUrl: string | null | undefined,
  unit: string,
): HeldNotes {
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
