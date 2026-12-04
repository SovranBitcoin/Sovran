/**
 * The rails a BIP 321 payment offered, as the transaction row and detail show
 * them. Kinds are grouped through METHOD_PRESENTATION, the one table that
 * names a kind's rail, so a BOLT-12 offer is Lightning here as it is in
 * "Choose how to pay".
 */
import { getMethodLabel, METHOD_PRESENTATION } from '@/features/send/lib/paymentMethodPresentation';

/** Which payment category a transaction actually used. */
export type UsedRail = 'lightning' | 'ecash' | 'onchain';

// Also the display order, after the used rail.
const USED_RAIL_LABEL: Record<UsedRail, string> = {
  lightning: getMethodLabel('lightningInvoice'),
  ecash: getMethodLabel('ecashToken'),
  onchain: getMethodLabel('onchainAddress'),
};
const RAIL_ORDER = Object.values(USED_RAIL_LABEL);

type Bip321Rail = { label: string; icon: string; used: boolean };

/**
 * One entry per rail offered, the used rail first. `optionKinds` is read from
 * saved scan annotations, so a kind this build does not know is skipped.
 */
export function bip321Rails(optionKinds: readonly string[], usedRail?: UsedRail): Bip321Rail[] {
  const usedLabel = usedRail ? USED_RAIL_LABEL[usedRail] : undefined;
  const rails = new Map<string, Bip321Rail>();
  for (const kind of optionKinds) {
    if (!Object.hasOwn(METHOD_PRESENTATION, kind)) continue;
    const { label, icon } = METHOD_PRESENTATION[kind as keyof typeof METHOD_PRESENTATION];
    if (!rails.has(label)) rails.set(label, { label, icon, used: label === usedLabel });
  }
  const rank = (rail: Bip321Rail) => {
    const index = RAIL_ORDER.indexOf(rail.label);
    return index === -1 ? RAIL_ORDER.length : index;
  };
  return [...rails.values()].sort((a, b) => Number(b.used) - Number(a.used) || rank(a) - rank(b));
}

/** The plain rail names for the clipboard, e.g. `Lightning, Onchain (used: Onchain)`. */
export function bip321RailsCopyText(optionKinds: readonly string[], usedRail?: UsedRail): string {
  const rails = bip321Rails(optionKinds, usedRail);
  const used = rails.find((rail) => rail.used);
  const names = rails.map((rail) => rail.label).join(', ');
  return used ? `${names} (used: ${used.label})` : names;
}
