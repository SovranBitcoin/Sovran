// `WalletContext.proofAmounts` is the ACTIVE unit's view and follows the unit
// switcher. A payment is in one unit from its first screen to its debit, so it
// reads its own unit's notes here.

import type { Manager } from '@cashu/coco-core';

import {
  CocoInternalsError,
  getAvailableProofs,
  getMintKeysets,
  getProofsBySecrets,
} from './core/cocoInternals';
import { errField, logger } from './logger';
import { composeSatoshis } from './offline';
import type { WalletContext } from './types';

const NONE: number[] = [];

/**
 * Note amounts, smallest first, carrying at the same index each note's NUT-02
 * `input_fee_ppk` (null where the keyset is not stored) and whether it is
 * withheld: its keyset is not stored, or is past its `final_expiry`, so the
 * mint need no longer redeem it. A plain array carries neither, and nothing
 * is then assumed of its notes.
 */
export type HeldNotes = number[] & {
  readonly feesPpk?: readonly (number | null)[];
  readonly withheld?: readonly boolean[];
};

export function notesWithFees(
  amounts: number[],
  feesPpk: readonly (number | null)[],
  withheld: readonly boolean[] = feesPpk.map((fee) => fee === null),
): HeldNotes {
  // Not enumerable: the list still compares and serialises as its amounts.
  return Object.defineProperties(amounts, {
    feesPpk: { value: feesPpk },
    withheld: { value: withheld },
  });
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
  keysets: readonly { id?: string; feePpk?: number; finalExpiry?: number }[],
  nowSec = Date.now() / 1000,
): Record<string, HeldNotes> {
  const keysetById = new Map(keysets.map((keyset) => [keyset.id, keyset]));
  const byUnit: Record<
    string,
    { amount: number; fee: number | null; withheld: boolean }[]
  > = {};
  for (const proof of proofs) {
    if (proof.usedByOperationId != null) continue;
    const keyset = keysetById.get(proof.id);
    (byUnit[(proof.unit || 'sat').toLowerCase()] ??= []).push({
      amount: Number(proof.amount.toString()),
      fee: keyset ? (keyset.feePpk ?? 0) : null,
      withheld:
        !keyset || (keyset.finalExpiry != null && keyset.finalExpiry <= nowSec),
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
          notes.map((note) => note.withheld),
        ),
      ];
    }),
  );
}

/**
 * Every unit's notes a send can use at one mint. A failed keyset read
 * withholds every note (logged); a failed note read throws, and is never
 * "holds no notes".
 */
export async function readNotesByUnit(
  manager: Manager,
  mintUrl: string,
): Promise<Record<string, HeldNotes>> {
  const [proofs, keysets] = await Promise.all([
    getAvailableProofs(manager, mintUrl),
    getMintKeysets(manager, mintUrl).catch((error: unknown) => {
      logger.error('heldNotes.keysets.unavailable', { error: errField(error) });
      return [];
    }),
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

/** What a prepared send says of the proofs it selected. */
export interface PreparedSelection {
  mintUrl?: string;
  unit?: string;
  inputProofSecrets?: string[];
}

/**
 * Whether the notes a prepared send selected may leave as a token as they
 * are, by the amount screen's own rule. The screen approved the amount from a
 * snapshot; Coco selects at Send from what is free then, by face value only.
 * A selection that is not listed, or cannot be read, does not pass.
 */
export async function preparedSendIsSendable(
  manager: Manager,
  { mintUrl, unit, inputProofSecrets: secrets }: PreparedSelection,
): Promise<boolean> {
  try {
    if (!mintUrl || !unit || !Array.isArray(secrets)) {
      throw new CocoInternalsError('PreparedSendOperation.inputProofSecrets');
    }
    const [proofs, keysets] = await Promise.all([
      getProofsBySecrets(manager, mintUrl, secrets),
      getMintKeysets(manager, mintUrl),
    ]);
    if (proofs.length !== secrets.length) return false;
    // Reserved by this very send: not a reason to leave them out here.
    const selected = proofs.map((proof) => ({ ...proof, usedByOperationId: undefined }));
    const notes = groupNotesByUnit(selected, keysets)[unit.toLowerCase()] ?? [];
    const amount = notes.reduce((total, note) => total + note, 0);
    return notes.length === secrets.length && composeSatoshis(notes, amount).exactMatch;
  } catch (error) {
    logger.error('heldNotes.preparedSend.unreadable', { error: errField(error) });
    return false;
  }
}
