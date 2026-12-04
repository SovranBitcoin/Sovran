import { classifyMeshToken, meshTokenDedupeKey } from 'wallet';

import { fitsNutDropQueue } from '@/shared/stores/profile/nutDropRedeemQueueStore';
import { extractCashuToken } from '@/shared/ui/composed/chat/extractCashuToken';

type NutDropDm =
  | {
      declined?: undefined;
      tokenHash: string;
      classification: 'locked-to-me' | 'bearer';
      entry: { token: string; mintUrl: string; amount: number; unit: string };
    }
  /** Why the redeem queue does not take the token. */
  | {
      declined: 'no_key' | 'locked_to_other' | 'invalid' | 'missing_mint' | 'over_limit';
      token: string;
    };

/**
 * What a private Bluetooth message means for the Nut Drop redeem queue: null
 * unless the whole message is a token, otherwise the entry to queue or why the
 * queue declines it. The redeem listener and the chat listener both go by this
 * one answer, so the chat hides a token only when the queue takes it; a
 * declined one stays in the thread for the person to redeem by hand.
 */
export function readNutDropDm(content: string, myPubkey33: string | null): NutDropDm | null {
  const token = extractCashuToken(content);
  if (!token || token.trim() !== content.trim()) return null;
  if (!myPubkey33) return { declined: 'no_key', token };

  const classified = classifyMeshToken(token, myPubkey33);
  // A private DM is addressed to us, so locked-to-me OR bearer is ours; one
  // locked to a different key is not (it shouldn't reach us in a DM).
  if (classified.classification === 'locked-to-other') {
    return { declined: 'locked_to_other', token };
  }
  // Its amount could not be read, and a bad amount fails the whole stored queue.
  if (classified.classification === 'invalid') return { declined: 'invalid', token };
  if (!classified.mintUrl) return { declined: 'missing_mint', token };

  const tokenHash = meshTokenDedupeKey(token);
  const entry = {
    token,
    mintUrl: classified.mintUrl,
    amount: classified.amount,
    unit: classified.unit ?? 'sat',
  };
  // A nearby peer must not be able to queue an entry an older release's
  // reader would fail the whole queue on.
  if (!fitsNutDropQueue(tokenHash, entry)) return { declined: 'over_limit', token };
  return { tokenHash, classification: classified.classification, entry };
}
