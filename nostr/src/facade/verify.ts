import { getEventHash, verifyEvent } from 'nostr-tools/pure';
import type { RawWireEvent } from './event';

// ---------------------------------------------------------------------------
// Event verification for everything that is not a DM envelope
//
// A relay, the Primal cache and a search index are all just somebody's server.
// What makes a kind-0 the profile of its author is the author's signature over
// it, so a replaceable event (profile, contact list, relay list) is used only
// after three checks, whichever source it came from:
//
//   1. its id is the hash of its own fields,
//   2. its Schnorr signature verifies against its pubkey,
//   3. its pubkey is one the caller asked for.
//
// and a fourth on its date: an event dated in the future is refused, because
// the newest `created_at` wins a merge and a forged far-future date would win
// it forever.
//
// Every candidate is checked in full BEFORE anything is chosen among them or
// counted as a duplicate: the newest is picked from events that passed
// (`latestKind0`), and an id is a repeat only of an event that passed. A copy
// with the right id and a bad signature, or a future date, therefore cannot
// take the place of the real event.
//
// A signature check is milliseconds of JavaScript, on the one thread the UI
// also runs on. So checks run in small chunks with a pause between them, and
// a verdict is remembered: a profile seen again (from a second source, or on
// the next refresh) costs a hash, not a signature check.
// ---------------------------------------------------------------------------

/** A replaceable event may be dated this far ahead of the local clock, for clock error. */
export const MAX_FUTURE_SKEW_SEC = 10 * 60;

type SignedEvent = Parameters<typeof verifyEvent>[0];

export type EventVerifierOptions = {
  /** The signature check (tests count calls). Defaults to nostr-tools' `verifyEvent`. */
  verify?: (event: SignedEvent) => boolean;
  /** Signature checks between pauses. Default 4. */
  chunkSize?: number;
  /** Hand the thread back between chunks. Default: a macrotask (`setTimeout 0`). */
  pause?: () => Promise<void>;
  /** Verdicts remembered: an id and a signature, about 200 bytes each. Default 5000. */
  maxRemembered?: number;
  /** Unix seconds; tests pin it. */
  now?: () => number;
};

export type AuthenticOptions = {
  /** Keep only events by these pubkeys. Absent: any author (a search result is keyed by its own). */
  authors?: readonly string[];
  /** Keep only these kinds. */
  kinds?: readonly number[];
};

export interface EventVerifier {
  /**
   * The events that are what they claim: asked for, correctly hashed, signed
   * by their pubkey and not dated in the future. Order is kept, and an id
   * appears once: the first copy of it that passed. Events that fail are left
   * out, never repaired. Never rejects.
   */
  authentic<T extends RawWireEvent>(events: readonly T[], options?: AuthenticOptions): Promise<T[]>;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

/** The fields a signature covers, well formed. Anything else cannot be an event. */
function isSignedShape(event: RawWireEvent): event is RawWireEvent & SignedEvent {
  const sig: unknown = (event as { sig?: unknown }).sig;
  return (
    typeof event.id === 'string' &&
    HEX_64.test(event.id) &&
    typeof event.pubkey === 'string' &&
    HEX_64.test(event.pubkey) &&
    typeof sig === 'string' &&
    HEX_128.test(sig) &&
    typeof event.kind === 'number' &&
    Number.isSafeInteger(event.created_at) && // NIP-01 seconds; a fraction would not survive being saved
    typeof event.content === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === 'string'))
  );
}

/**
 * The seven signed fields and nothing else. nostr-tools remembers a verdict on
 * the object it checked, under a symbol that a spread copies along: an object
 * built from an already-verified event with one field changed would be waved
 * through. A fresh object is checked for what it says.
 */
export function signedFieldsOf(event: SignedEvent): SignedEvent {
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  return { id, pubkey, created_at, kind, tags, content, sig };
}

export function hashesToId(event: Parameters<typeof getEventHash>[0] & { id: string }): boolean {
  try {
    return getEventHash(event) === event.id;
  } catch {
    return false;
  }
}

export function createEventVerifier(options: EventVerifierOptions = {}): EventVerifier {
  const verify = options.verify ?? verifyEvent;
  const chunkSize = Math.max(1, options.chunkSize ?? 4);
  const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const maxRemembered = options.maxRemembered ?? 5_000;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  /** id → the signature that verified for it. */
  const verdicts = new Map<string, string>();

  /**
   * A remembered verdict holds only for the same bytes: the same signature,
   * and fields that still hash to the id.
   */
  const remembered = (event: SignedEvent) =>
    verdicts.get(event.id) === event.sig && hashesToId(event);

  return {
    async authentic(events, wanted = {}) {
      const authors = wanted.authors ? new Set(wanted.authors) : null;
      const kinds = wanted.kinds ? new Set(wanted.kinds) : null;
      const latest = now() + MAX_FUTURE_SKEW_SEC;
      const out: (typeof events)[number][] = [];
      /** Ids already in `out`. Only an event that passed every check is recorded. */
      const passed = new Set<string>();
      const keep = (event: (typeof events)[number] & SignedEvent) => {
        if (passed.has(event.id)) return;
        passed.add(event.id);
        out.push(event);
      };
      let checked = 0;
      for (const event of events) {
        if (!isSignedShape(event)) continue;
        if (kinds && !kinds.has(event.kind)) continue;
        if (authors && !authors.has(event.pubkey)) continue;
        if (event.created_at <= 0 || event.created_at > latest) continue;
        if (remembered(event)) {
          keep(event);
          continue;
        }
        if (checked > 0 && checked % chunkSize === 0) {
          await pause();
          // Another caller may have verified it while this one stood aside.
          if (remembered(event)) {
            keep(event);
            continue;
          }
        }
        checked += 1;
        let valid = false;
        try {
          valid = verify(signedFieldsOf(event));
        } catch {
          valid = false;
        }
        if (!valid) continue;
        verdicts.set(event.id, event.sig);
        if (verdicts.size > maxRemembered) {
          const oldest = verdicts.keys().next().value;
          if (oldest !== undefined) verdicts.delete(oldest);
        }
        keep(event);
      }
      return out;
    },
  };
}

/** The verifier every tier shares unless it is given its own, so a profile verified for one source is not verified again for another. */
export const sharedEventVerifier: EventVerifier = createEventVerifier();
