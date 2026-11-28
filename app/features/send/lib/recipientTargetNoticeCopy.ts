import type { RecipientTargetNotice } from 'wallet';

/**
 * The one-button notice shown on the pay screen when the re-read of a
 * contact's Lightning address found something the user has to know before
 * they pay: the address is not the one they started with, or it could not be
 * re-read. The address named is the one the payment will go to.
 */
export function recipientTargetNoticeCopy(
  notice: RecipientTargetNotice,
  context: { meltTarget: string; name?: string | null }
): { title: string; testID: string; description: string; icon: string } {
  const whose = context.name ? `${context.name}’s` : 'their';
  if (notice.kind === 'changed') {
    return {
      title: 'Lightning address changed',
      testID: 'recipient-address-changed-ok',
      description: `This payment will go to ${context.meltTarget}, the address on ${whose} profile now. Check it before you pay.`,
      icon: 'mdi:alert-circle-outline',
    };
  }
  return {
    title: 'Address not re-checked',
    testID: 'recipient-address-unchecked-ok',
    description: `The network could not be reached to re-check ${whose} Lightning address. This payment will go to ${context.meltTarget}, the address on their profile when it was last read.`,
    icon: 'mdi:alert-circle-outline',
  };
}
