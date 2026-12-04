import { useEffect, useRef, useState } from 'react';

import { cashuLog } from '@/shared/lib/logger';
import {
  collectRoutstrLeftovers,
  describeRoutstrRecovery,
  readSdkRecoveryCounts,
  storeRecoveryCounts,
  type RoutstrRecoveryStatus,
} from '@/shared/lib/routstr/recovery';
import { selectActivePubkey, useProfileStore } from '@/shared/stores/global/profileStore';
import {
  keepBothRoutstrCredentialCopies,
  useRoutstrStore,
} from '@/shared/stores/profile/routstrStore';

/**
 * What the recovery screen shows for Routstr money outside the wallet.
 *
 * - `hidden`: nothing is known to be left (or the SDK records are still being
 *   read and the store has none).
 * - `loading`: the store has rows; the SDK records are still being read.
 * - `pending`: leftovers exist and no pass has run on this screen.
 * - `collecting`: a pass is running.
 * - `unresolved`: a pass ran and kept rows: offline, unknown node, spent replay.
 * - `settled`: a pass ran and nothing is left. Its message stands alone, not in
 *   the row with the action.
 * - `conflict`: the account's plain copy and keychain copy of its credentials
 *   differ, so the store did not load and its rows cannot be counted or
 *   collected. Shown before anything else, with Fix in place of Collect.
 */
type RoutstrRecoveryCard =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'pending' }
  | { kind: 'collecting' }
  | { kind: 'unresolved'; message: string }
  | { kind: 'settled'; message: string }
  | { kind: 'conflict'; message: string; fixing: boolean };

const COPIES_DISAGREE =
  "This account's AI credentials are saved in two copies that don't match. Fix keeps everything from both.";
const FIX_FAILED = "Couldn't fix the AI credentials. Both copies are kept — try again later.";

const FAILED: RoutstrRecoveryStatus = {
  kind: 'unresolved',
  message: "Couldn't check AI nodes. Your credentials are kept — try again later.",
};

/** One pass. `null` when it was aborted, so a stale answer is never shown. */
async function runCollect(signal: AbortSignal): Promise<RoutstrRecoveryStatus | null> {
  try {
    const report = await collectRoutstrLeftovers({ signal });
    return signal.aborted ? null : describeRoutstrRecovery(report);
  } catch (error) {
    if (signal.aborted) return null;
    // Shown in the card instead of escaping the press handler unhandled.
    cashuLog.warn('recovery.ai_reclaim.failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return FAILED;
  }
}

/** One fix. False when the keychain could not be written or the copies still differ. */
async function runFix(): Promise<boolean> {
  try {
    await keepBothRoutstrCredentialCopies();
    return !useRoutstrStore.getState().credentialCopiesDisagree;
  } catch (error) {
    cashuLog.warn('recovery.ai_fix.failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

export function useRoutstrRecoveryCard(enabled: boolean): {
  card: RoutstrRecoveryCard;
  collect: () => Promise<void>;
  fix: () => Promise<void>;
} {
  const pubkey = useProfileStore(selectActivePubkey);
  const storeTotal = useRoutstrStore((s) => storeRecoveryCounts(s).total);
  const [sdkTotal, setSdkTotal] = useState<number | null>(null);
  const [status, setStatus] = useState<RoutstrRecoveryStatus | null>(null);
  const [collecting, setCollecting] = useState(false);
  const [readCount, setReadCount] = useState(0);
  const passRef = useRef<AbortController | null>(null);
  const copiesDisagree = useRoutstrStore((s) => s.credentialCopiesDisagree);
  const [fixing, setFixing] = useState(false);
  const [fixFailed, setFixFailed] = useState(false);
  const fixRef = useRef(false);

  // A different account starts from nothing: its own records, no old answer,
  // and any pass still running for the previous one is stopped.
  useEffect(() => {
    if (!enabled || !pubkey) return;
    const controller = new AbortController();
    void readSdkRecoveryCounts(pubkey)
      .then((counts) => {
        if (!controller.signal.aborted) setSdkTotal(counts.total);
      })
      .catch((error) => {
        cashuLog.warn('recovery.ai_reclaim.count_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        if (!controller.signal.aborted) setSdkTotal(0);
      });
    return () => {
      controller.abort();
    };
  }, [enabled, pubkey, readCount]);

  useEffect(
    () => () => {
      passRef.current?.abort();
      passRef.current = null;
      setStatus(null);
      setCollecting(false);
      setSdkTotal(null);
      setFixFailed(false);
    },
    [pubkey]
  );

  const fix = async () => {
    // The ref, as in `collect`: two presses can land before the render that shows it.
    if (!enabled || fixRef.current) return;
    fixRef.current = true;
    setFixing(true);
    setFixFailed(false);
    const fixed = await runFix();
    fixRef.current = false;
    setFixing(false);
    setFixFailed(!fixed);
  };

  const collect = async () => {
    // The ref, not `collecting`: two presses can land before the render that
    // shows it. A second pass that stopped the first would join its sweep and
    // report the rows that sweep never reached as settled.
    if (!enabled || passRef.current) return;
    const controller = new AbortController();
    passRef.current = controller;
    setCollecting(true);
    setStatus(null);
    const next = await runCollect(controller.signal);
    // Stopped by an account change, which has already cleared the ref.
    if (next === null) return;
    passRef.current = null;
    setStatus(next);
    setCollecting(false);
    setReadCount((n) => n + 1);
  };

  const conflict = copiesDisagree || fixing ? { fixing, failed: fixFailed } : null;
  const card = toCard({ enabled, conflict, collecting, status, storeTotal, sdkTotal });
  return { card, collect, fix };
}

function toCard(input: {
  enabled: boolean;
  conflict: { fixing: boolean; failed: boolean } | null;
  collecting: boolean;
  status: RoutstrRecoveryStatus | null;
  storeTotal: number;
  sdkTotal: number | null;
}): RoutstrRecoveryCard {
  if (!input.enabled) return { kind: 'hidden' };
  if (input.conflict) {
    const message = input.conflict.failed ? FIX_FAILED : COPIES_DISAGREE;
    return { kind: 'conflict', message, fixing: input.conflict.fixing };
  }
  if (input.collecting) return { kind: 'collecting' };
  if (input.status) return input.status;
  if (input.sdkTotal === null)
    return input.storeTotal > 0 ? { kind: 'loading' } : { kind: 'hidden' };
  return input.storeTotal + input.sdkTotal > 0 ? { kind: 'pending' } : { kind: 'hidden' };
}
