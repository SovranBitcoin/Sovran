import {
  buildMethodAwareMintCandidates,
  createAmountEntryMethodContext,
} from '../../mint-capabilities';
import { pickPreferredCandidate } from '../../mint-selection';
import type { MintMethodRequirement, WalletContext } from '../../types';
import type { FlowContext, FlowTransitionResult } from '../types';

function selectLightningMint(
  walletCtx: WalletContext,
  unit: string,
): string | null {
  const requirement: MintMethodRequirement = {
    operation: 'mint',
    method: 'bolt11',
    unit,
  };
  const eligible = buildMethodAwareMintCandidates(walletCtx, requirement)
    .filter((candidate) => candidate.status !== 'disabled');
  return pickPreferredCandidate(
    eligible,
    walletCtx.preferredMintUrl,
    walletCtx.recentMintUrls,
  )?.mintUrl ?? null;
}

export function startReceiveLightningFlow(
  walletCtx: WalletContext,
  unit: string,
): FlowTransitionResult<'enterAmount'> {
  const mintUrl = selectLightningMint(walletCtx, unit);
  const context: FlowContext = {
    unit,
    destination: 'mintQuote',
    mintUrl: mintUrl ?? '',
    mintQuoteMethod: 'bolt11',
  };

  return {
    step: 'enterAmount',
    context,
    data: {
      unit,
      preselectedMintUrl: mintUrl ?? undefined,
      constraints: {
        destination: 'mintQuote',
        methodContext: createAmountEntryMethodContext(walletCtx),
      },
    },
  };
}

/** START_RECEIVE → the receive hub (QR Display / Scan QR / Fixed Amount / Paste). */
export function startReceiveFlow(
  walletCtx: WalletContext,
  unit: string,
): FlowTransitionResult<'receiveHub'> {
  return {
    step: 'receiveHub',
    context: { unit },
    data: { unit, methodContext: createAmountEntryMethodContext(walletCtx) },
  };
}

/**
 * SHOW_RECEIVE_QR → the receive QR display (standing-rail tabs). Opens with a
 * clean `{unit}` context — same self-cleaning rule as the persist-only mint
 * scopes — so a stale destination from a backed-out Fixed Amount flow can't
 * resolve into an unexpected step later.
 */
export function startReceiveQrFlow(
  walletCtx: WalletContext,
  unit: string,
): FlowTransitionResult<'navigateToReceive'> {
  return {
    step: 'navigateToReceive',
    context: { unit },
    data: { unit, methodContext: createAmountEntryMethodContext(walletCtx) },
  };
}
