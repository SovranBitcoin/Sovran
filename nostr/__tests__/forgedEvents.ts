import { schnorr } from '@noble/curves/secp256k1.js';
import { getEventHash } from 'nostr-tools/pure';
import type { Person, SignedEvent } from './signedEvents';

// ---------------------------------------------------------------------------
// Forgeries that need a raw Schnorr signature: nostr-tools only signs an event
// as its own author. Kept apart from `signedEvents.ts`, which the app's tests
// import too.
// ---------------------------------------------------------------------------

/**
 * An event that claims `pubkey` as its author, with the correct id for those
 * fields, signed over THAT id by `signer`, who is someone else. The digest is
 * right and the signature is a genuine one over it; the only thing wrong is
 * whose key made it.
 */
export function signedByAnotherKey(
  pubkey: string,
  signer: Person,
  kind: number,
  content: string,
  createdAt: number,
  tags: string[][] = [],
): SignedEvent {
  const unsigned = { pubkey, kind, content, created_at: createdAt, tags };
  const id = getEventHash(unsigned);
  const sig = Buffer.from(schnorr.sign(Buffer.from(id, 'hex'), signer.secret)).toString('hex');
  return { ...unsigned, id, sig };
}

/** Whether `sig` is a valid Schnorr signature over `id` by `pubkey`. */
export function isSignatureBy(sig: string, id: string, pubkey: string): boolean {
  return schnorr.verify(Buffer.from(sig, 'hex'), Buffer.from(id, 'hex'), Buffer.from(pubkey, 'hex'));
}
