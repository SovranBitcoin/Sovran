// ---------------------------------------------------------------------------
// Wallet balance breakdown (framework-agnostic)
// ---------------------------------------------------------------------------
//
// One shape describing wallet money in every state a UI needs:
//
//   spendable  — ready proofs (coco BalanceSnapshot.spendable)
//   reserved   — proofs claimed by an in-flight operation (BalanceSnapshot.reserved)
//   total      — spendable + reserved (coco BalanceSnapshot.total)
//   pending    — cancellable ecash SENDS awaiting finalize (subset of reserved)
//   redeeming  — received-but-unredeemed (executing) ecash, not in balance yet
//
// `spendable/reserved/total` come from coco's balance API; `pending` from its
// prepared and pending send operations and `redeeming` from in-flight receive
// ops. The React binding (useColadaBalance) wires the data.

import type { BalancesByMint } from "@cashu/coco-core";

export interface WalletBalanceBreakdown {
  spendable: number;
  reserved: number;
  total: number;
  pending: number;
  redeeming: number;
  byMint: BalancesByMint;
}

export function emptyBalanceBreakdown(): WalletBalanceBreakdown {
  return {
    spendable: 0,
    reserved: 0,
    total: 0,
    pending: 0,
    redeeming: 0,
    byMint: {},
  };
}
