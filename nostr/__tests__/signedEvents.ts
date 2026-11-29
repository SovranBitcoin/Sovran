import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';

// ---------------------------------------------------------------------------
// Real, signed events for tests. A profile or a contact list is used only when
// its id is the hash of its fields and its signature verifies, so a test that
// wants a tier to return something has to hand it an event a person signed.
// ---------------------------------------------------------------------------

export type Person = { secret: Uint8Array; pubkey: string };

/** A stable keypair per number, so a test can name its people. */
export function person(n: number): Person {
  const secret = new Uint8Array(32);
  secret[31] = (n % 250) + 1;
  secret[30] = Math.floor(n / 250) + 1;
  return { secret, pubkey: getPublicKey(secret) };
}

export type SignedEvent = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
  sig: string;
};

export function signed(
  who: Person,
  kind: number,
  content: string,
  createdAt: number,
  tags: string[][] = [],
): SignedEvent {
  // Through JSON, as it arrives off a socket: a plain object, no cached verdict.
  return JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: createdAt, tags, content }, who.secret)),
  ) as SignedEvent;
}

/** A kind-0 with these fields as its JSON content. */
export function kind0(who: Person, fields: Record<string, unknown>, createdAt: number): SignedEvent {
  return signed(who, 0, JSON.stringify(fields), createdAt);
}

/**
 * A verifier that takes every event at its word, for tests about something
 * other than authenticity (batching, merge order, request counts) that script
 * a tier's answer by hand. It still applies the author and kind the tier asked
 * for. Tests of authenticity use the real verifier.
 */
export const trustingVerifier = {
  authentic: async <T extends { pubkey?: string; kind: number }>(
    events: readonly T[],
    wanted: { authors?: readonly string[]; kinds?: readonly number[] } = {},
  ): Promise<T[]> =>
    events.filter(
      (event) =>
        (!wanted.authors || (typeof event.pubkey === 'string' && wanted.authors.includes(event.pubkey))) &&
        (!wanted.kinds || wanted.kinds.includes(event.kind)),
    ),
};
