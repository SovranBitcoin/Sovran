/**
 * @fileoverview When the npub.cash fallback may say the recipient published no
 * Lightning address.
 *
 * The wallet words the fallback option as "They haven't published a Lightning
 * address…", which is true of a contact whose verified profile has none. It is
 * not something the app knows while that profile is still a saved or indexed
 * copy awaiting its verified kind-0 (the address such a copy carried is
 * withheld, not absent), nor once the verified profile turns out to have one.
 * There the option keeps its label and the caution to check they use
 * npub.cash, without the claim.
 */
import { extractLightningTarget } from 'wallet';

/** The sentence the wallet opens the fallback's caution with (`availability.ts`). */
const NO_ADDRESS_CLAIM = "They haven't published a Lightning address. ";

/**
 * True when the cached profile cannot back "they haven't published an
 * address": it is not a verified kind-0, or it is one and carries an address.
 * False with no profile at all, which keeps the wallet's wording as it was.
 */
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
