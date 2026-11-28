import { useState } from 'react';

import { meltQuotePayAvailability, REQUOTE_REASON_CODE } from 'wallet';
import type { UseScreenActionsResult } from 'wallet/react';

import type { ResolvedTimeline } from '@/features/transactions';

/**
 * The Pay button of a melt screen, as its footer draws it.
 *
 * Pay reads the timeline's verdict on the quote, on the timeline's clock: an
 * expired quote is never paid as it stands. A live preview re-quotes (the
 * payment flow shows the new fee before anything is paid); otherwise Pay goes.
 *
 * While the expiry is being read Pay holds its place, disabled, and keeps that
 * place when the answer is no, so the footer never moves under the answer. An
 * expiry that stays unknown is the payment flow's to judge, at the tap.
 */
export function useMeltPay({
  pay,
  timeline,
  canRequote,
}: {
  pay: UseScreenActionsResult<'meltQuote'>['actions']['pay'];
  timeline: ResolvedTimeline | null;
  canRequote: boolean;
}): {
  shown: boolean;
  disabled: boolean;
  requote: boolean;
  reason?: string;
  press: () => Promise<void>;
} {
  const reading = !!timeline?.awaitingInputs;
  const entryId = timeline?.entryId ?? '';
  const offer = meltQuotePayAvailability(pay, timeline?.model, { canRequote });
  const requote = offer.reasonCode === REQUOTE_REASON_CODE;
  const [heldFor, setHeldFor] = useState<string | null>(null);
  if (reading && pay.available && heldFor !== entryId) setHeldFor(entryId);
  // Only for as long as the payment itself could still be paid.
  const held = heldFor === entryId && pay.available;
  return {
    shown: offer.available || held,
    disabled: reading || !offer.available,
    requote,
    reason: offer.reason,
    press: () => (requote ? pay.execute({ requote: true }) : pay.execute()),
  };
}
