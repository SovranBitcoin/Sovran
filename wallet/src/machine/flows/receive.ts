import {
  buildMethodAwareMintCandidates,
  createAmountEntryMethodContext,
} from '../../mint-capabilities';
import type { MintMethodRequirement, WalletContext } from '../../types';
import type { FlowContext, FlowStep, StepDataMap } from '../types';

interface ReceiveFlowTransitionResult<S extends FlowStep = FlowStep> {
  step: S;
  context: FlowContext;
  data: StepDataMap[S];
}

function selectLightningMint(
  walletCtx: WalletContext,
  unit: string,
): string | null {
  const requirement: MintMethodRequirement = {
    operation: 'mint',
    method: 'bolt11',
    unit,
  };
  const candidates = buildMethodAwareMintCandidates(walletCtx, requirement);
  const preferred = walletCtx.preferredMintUrl;
  return (
    (preferred &&
    candidates.find((candidate) => candidate.mintUrl === preferred)?.status !==
      'disabled'
      ? preferred
      : candidates.find((candidate) => candidate.status !== 'disabled')
          ?.mintUrl) ?? null
  );
}

export function startReceiveLightningFlow(
  walletCtx: WalletContext,
  unit: string,
): ReceiveFlowTransitionResult<'enterAmount'> {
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
): ReceiveFlowTransitionResult<'receiveHub'> {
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
): ReceiveFlowTransitionResult<'navigateToReceive'> {
  return {
    step: 'navigateToReceive',
    context: { unit },
    data: { unit, methodContext: createAmountEntryMethodContext(walletCtx) },
  };
}
