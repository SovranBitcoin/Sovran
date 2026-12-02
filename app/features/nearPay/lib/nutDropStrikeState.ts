/**
 * Pure derivation of the NearPay lightning-strike map from the Nut Drop
 * redeem queue. No timers, no store access — the hook feeds snapshots in and
 * schedules a re-derive for `nextDeadline`; this module decides what each
 * sender's avatar should be doing.
 *
 * Lifecycle per peer:
 *   live entry (pending/redeeming)        → 'active'  (crackle)
 *   all tracked entries redeemed + ≥MIN   → 'success' (resolve pulse, then gone)
 *   retry-waiting entry + ≥MIN            → 'waiting' (accepted, retry later)
 *   all terminal but not redeemed         → 'fading'  (quiet fade, then gone)
 *   still active at MAX cap               → 'fading'  (backoff-stuck entries)
 *
 * Entries that were already terminal when the screen mounted (the baseline
 * set) never animate — reopening the screen after a redemption shows nothing.
 */

import { isMeshRedeemDue, meshRedeemPhase, type MeshRedeemEntry } from 'wallet/redeemEntry';

export type StrikeStatus = 'active' | 'success' | 'waiting' | 'fading';

export interface StrikeState {
  status: StrikeStatus;
  /** When this peer's strike first became active (UNIX ms). */
  activatedAt: number;
  /** 'ambient' when the entry was already mid-redemption at first snapshot. */
  entrance: 'strike' | 'ambient';
  /** When the current status was entered (UNIX ms) — drives removal. */
  statusChangedAt: number;
  /**
   * This sender's redeemed (non-baseline) amounts, one sum per unit in the
   * order first seen — present on 'success' states only. Feeds the receive
   * celebration's amount reveal; a sender's token carries any unit its mint
   * has, and amounts in different units are never added together.
   * Per-cycle delta, NOT a session total: the hook retires the contributing
   * hashes (below) into its terminal baseline as soon as a success state is
   * observed, so redeemed entries lingering in the queue store (24h TTL)
   * never recount into a later drop from the same sender.
   */
  redeemed?: readonly RedeemedAmount[];
  /** Token hashes whose amounts are included in `redeemed`. */
  redeemedHashes?: readonly string[];
  /** Every tracked (non-baseline) token hash behind this strike: the payments
   *  whose outcome haptic the ceremony announces. */
  tokenHashes?: readonly string[];
}

export interface RedeemedAmount {
  amount: number;
  unit: string;
}

/** True when two strikes report the same redeemed amounts. */
export function sameRedeemed(
  a: readonly RedeemedAmount[] | undefined,
  b: readonly RedeemedAmount[] | undefined
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.length === b.length &&
    a.every((part, index) => part.amount === b[index].amount && part.unit === b[index].unit)
  );
}

export type StrikeQueueEntry = Pick<
  MeshRedeemEntry,
  'status' | 'attempts' | 'nextAttemptAt' | 'senderPeerID' | 'receivedAt' | 'amount' | 'unit'
>;

/** Minimum visible strike duration — instant redemptions still get a beat. */
export const STRIKE_MIN_VISIBLE_MS = 1400;
/** Hard cap — backoff-stuck entries stop strobing here. */
export const STRIKE_MAX_ACTIVE_MS = 8000;
/** How long the success resolve stays mounted before removal. */
export const STRIKE_SUCCESS_LINGER_MS = 900;
/** How long the accepted/waiting resolve stays mounted before removal. */
export const STRIKE_WAITING_LINGER_MS = 900;
/** How long the fade-out stays mounted before removal. */
export const STRIKE_FADE_LINGER_MS = 350;

const LINGER_MS_BY_STATUS = {
  success: STRIKE_SUCCESS_LINGER_MS,
  waiting: STRIKE_WAITING_LINGER_MS,
  fading: STRIKE_FADE_LINGER_MS,
} satisfies Record<Exclude<StrikeStatus, 'active'>, number>;

/**
 * How an entry counts toward its sender's strike: still being tried, accepted
 * with a retry not yet due, received, or ended without arriving.
 */
function strikeBucket(
  entry: StrikeQueueEntry,
  now: number
): 'live' | 'waiting' | 'redeemed' | 'failed' {
  const phase = meshRedeemPhase(entry);
  switch (phase.kind) {
    case 'waiting':
      return isMeshRedeemDue(phase, now) ? 'live' : 'waiting';
    case 'redeeming':
      return 'live';
    case 'redeemed':
      return 'redeemed';
    case 'spent':
    case 'untrusted-mint':
    case 'failed':
      return 'failed';
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

export interface DeriveStrikeMapInput {
  entries: Record<string, StrikeQueueEntry>;
  prev: ReadonlyMap<string, StrikeState>;
  /** Token hashes already terminal when the screen mounted — never animate. */
  baselineTerminalHashes: ReadonlySet<string>;
  /** Token hashes already LIVE at the first snapshot — ambient entrance. */
  baselineLiveHashes: ReadonlySet<string>;
  now: number;
}

interface DeriveStrikeMapResult {
  map: Map<string, StrikeState>;
  /** Earliest future time (UNIX ms) at which the map must be re-derived, or null. */
  nextDeadline: number | null;
}

export function deriveStrikeMap(input: DeriveStrikeMapInput): DeriveStrikeMapResult {
  const { entries, prev, baselineTerminalHashes, baselineLiveHashes, now } = input;

  // Group the queue by sender, ignoring baseline-terminal entries and
  // entries with no sender attribution.
  const byPeer = new Map<
    string,
    {
      live: number;
      waiting: number;
      redeemed: number;
      failed: number;
      ambient: boolean;
      redeemedAmounts: RedeemedAmount[];
      redeemedHashes: string[];
      hashes: string[];
    }
  >();
  for (const [hash, entry] of Object.entries(entries)) {
    if (!entry.senderPeerID) continue;
    if (baselineTerminalHashes.has(hash)) continue;
    const bucket = byPeer.get(entry.senderPeerID) ?? {
      live: 0,
      waiting: 0,
      redeemed: 0,
      failed: 0,
      ambient: false,
      redeemedAmounts: [],
      redeemedHashes: [],
      hashes: [],
    };
    bucket.hashes.push(hash);
    switch (strikeBucket(entry, now)) {
      case 'waiting':
        bucket.waiting += 1;
        break;
      case 'live':
        bucket.live += 1;
        if (baselineLiveHashes.has(hash)) bucket.ambient = true;
        break;
      case 'redeemed': {
        bucket.redeemed += 1;
        bucket.redeemedHashes.push(hash);
        const sameUnit = bucket.redeemedAmounts.find((part) => part.unit === entry.unit);
        if (sameUnit) sameUnit.amount += entry.amount;
        else bucket.redeemedAmounts.push({ amount: entry.amount, unit: entry.unit });
        break;
      }
      case 'failed':
        bucket.failed += 1;
        break;
    }
    byPeer.set(entry.senderPeerID, bucket);
  }

  const map = new Map<string, StrikeState>();
  let nextDeadline: number | null = null;
  const propose = (deadline: number) => {
    if (deadline <= now) return;
    nextDeadline = nextDeadline === null ? deadline : Math.min(nextDeadline, deadline);
  };

  for (const [peerID, bucket] of byPeer) {
    const previous = prev.get(peerID);
    // A success/waiting/fading state that already ran its linger is gone for good —
    // don't resurrect it from the same (now stale) queue entries.
    if (previous && previous.status !== 'active') {
      const linger = LINGER_MS_BY_STATUS[previous.status];
      if (now - previous.statusChangedAt >= linger) continue;
      map.set(peerID, previous);
      propose(previous.statusChangedAt + linger);
      continue;
    }

    const activatedAt = previous?.activatedAt ?? now;
    const entrance = previous?.entrance ?? (bucket.ambient ? 'ambient' : 'strike');
    const activeFor = now - activatedAt;
    const tokenHashes = bucket.hashes;

    if (bucket.live > 0) {
      if (activeFor >= STRIKE_MAX_ACTIVE_MS) {
        map.set(peerID, {
          status: 'fading',
          activatedAt,
          entrance,
          statusChangedAt: now,
          tokenHashes,
        });
        propose(now + STRIKE_FADE_LINGER_MS);
      } else {
        map.set(peerID, {
          status: 'active',
          activatedAt,
          entrance,
          statusChangedAt: activatedAt,
          tokenHashes,
        });
        propose(activatedAt + STRIKE_MAX_ACTIVE_MS);
      }
      continue;
    }

    if ((bucket.redeemed > 0 || bucket.waiting > 0) && bucket.failed === 0) {
      if (!previous) continue; // already terminal or waiting before this screen tracked it
      if (activeFor < STRIKE_MIN_VISIBLE_MS) {
        // Hold the crackle until the minimum beat has played.
        map.set(peerID, {
          status: 'active',
          activatedAt,
          entrance,
          statusChangedAt: activatedAt,
          tokenHashes,
        });
        propose(activatedAt + STRIKE_MIN_VISIBLE_MS);
      } else if (bucket.redeemed > 0) {
        map.set(peerID, {
          status: 'success',
          activatedAt,
          entrance,
          statusChangedAt: now,
          redeemed: bucket.redeemedAmounts,
          redeemedHashes: bucket.redeemedHashes,
          tokenHashes,
        });
        propose(now + STRIKE_SUCCESS_LINGER_MS);
      } else {
        map.set(peerID, {
          status: 'waiting',
          activatedAt,
          entrance,
          statusChangedAt: now,
          tokenHashes,
        });
        propose(now + STRIKE_WAITING_LINGER_MS);
      }
      continue;
    }

    if (bucket.failed > 0 && previous) {
      map.set(peerID, {
        status: 'fading',
        activatedAt,
        entrance,
        statusChangedAt: now,
        tokenHashes,
      });
      propose(now + STRIKE_FADE_LINGER_MS);
    }
  }

  // Carry forward lingering success/fading states whose peers vanished from
  // the queue grouping (e.g. entries pruned mid-linger).
  for (const [peerID, state] of prev) {
    if (map.has(peerID) || state.status === 'active') continue;
    const linger = LINGER_MS_BY_STATUS[state.status];
    if (now - state.statusChangedAt < linger) {
      map.set(peerID, state);
      propose(state.statusChangedAt + linger);
    }
  }

  return { map, nextDeadline };
}
