/**
 * @fileoverview When the npub.cash fallback may say the recipient published no
 * Lightning address. The wallet's wording says so, which the app does not know
 * while their profile is a saved or indexed copy awaiting its verified kind-0
 * (that copy's address is withheld, not absent), or once the verified profile
 * turns out to have one. There the option keeps its label and caution, without
 * the claim.
 */
import { extractLightningTarget } from 'wallet';

/** The sentence the wallet opens the fallback's caution with (`availability.ts`). */
const NO_ADDRESS_CLAIM = "They haven't published a Lightning address. ";

/** The cached profile cannot back the claim. False with no profile: the wording stays as it was. */
export function recipientAddressUnsettled(
  profile:
    | { verified?: boolean | undefined; lud16?: string | undefined; lud06?: string | undefined }
    | undefined
): boolean {
  if (!profile) return false;
  return profile.verified !== true || extractLightningTarget(profile) !== null;
}

/** A fallback description without the claim; any other description unchanged. */
export function withoutNoAddressClaim(description: string | undefined): string | undefined {
  return description?.replace(NO_ADDRESS_CLAIM, '');
}
