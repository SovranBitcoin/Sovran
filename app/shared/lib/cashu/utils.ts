import { type Manager } from '@cashu/coco-core';
import { decodeEcashTokenMetadata } from 'wallet';
import { createDefaultOperations } from 'wallet/operations';
import { withRollbackIntent } from 'wallet/rollbackIntent';
import type { SyntheticReceiveHistoryEntry } from './syntheticHistory';

import { log, mintUrlLogFields } from '../logger';
import { mintLocalId } from '../id';

/**
 * Builds a `ReceiveHistoryEntry` from a decoded token.
 *
 * Centralises the pattern that was duplicated in ReceiveScreen and UserMessagesScreen —
 * each constructing the same shape manually. Token decoding (amount, mint, unit,
 * P2PK lock) is owned by colada's `decodeEcashTokenMetadata`.
 *
 * @param rawToken  The original encoded token string (stored in metadata for re-encoding)
 * @param unitOverride  Explicit unit; falls back to `decoded.unit ?? 'sat'`
 */
export function buildReceiveHistoryEntry(
  rawToken: string,
  unitOverride?: string
): SyntheticReceiveHistoryEntry {
  log.info('cashu.utils.build_receive_history_entry', { tokenLen: rawToken.length, unitOverride });
  const decoded = decodeEcashTokenMetadata(rawToken);
  if (!decoded) {
    log.error('cashu.utils.build_receive_history_entry.decode_failed', {
      tokenLen: rawToken.length,
      unitOverride,
    });
    throw new Error('Failed to decode ecash token');
  }
  const p2pkPubkey = decoded.p2pkPubkey;
  const amount = decoded.amount;
  log.debug('cashu.utils.build_receive_history_entry.decoded', {
    amount: String(amount),
    ...mintUrlLogFields(decoded.mint),
    hasP2pk: !!p2pkPubkey,
  });
  const now = Date.now();
  const id = mintLocalId('receive');
  return {
    id,
    type: 'receive',
    source: 'legacy',
    legacyHistoryId: id,
    amount,
    unit: unitOverride ?? decoded.unit ?? 'sat',
    mintUrl: decoded.mint,
    createdAt: now,
    updatedAt: now,
    metadata: {
      rawToken,
      ...(p2pkPubkey ? { p2pkPubkey } : {}),
    },
    state: 'prepared',
  };
}

// ============================================================================
// Pending Ecash Send Helpers
// ============================================================================

/**
 * Takes a pending send back for Transactions (a row's swipe and "cancel
 * all") with the wallet's own `rollbackSend`, so the list and the send's
 * screen agree on what was taken back: a reclaim Coco resolved without
 * swapping at the mint is not. False when it was not or that could not be
 * told (logged); true also for a send already back.
 */
export async function attemptRollback(mgr: Manager, operationId: string): Promise<boolean> {
  try {
    const { rollbackSend } = createDefaultOperations({ getManager: () => mgr });
    if (!rollbackSend) throw new Error('colada rollbackSend operation missing');
    // The person asked for this: Coco's rollback event for it is not a
    // failure to tell.
    const result = await withRollbackIntent(operationId, 'user', () => rollbackSend(operationId));
    if (result.kind !== 'unknown') return true;
    log.warn('cashu.utils.rollback.not_taken_back', { operationId, reason: result.reason });
    return false;
  } catch (error) {
    log.error('cashu.utils.rollback.failed', { operationId, error });
    return false;
  }
}
