import { z } from 'zod';

/**
 * An event id or a public key on the wire: 32 bytes as lowercase hex (NIP-01).
 * Anything else is not an id, whatever the sender says, and is refused where
 * it is parsed instead of being carried into a cache or a filter.
 */
export const NostrHexId = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Ceilings for what one event may carry. They are for refusing input built to
 * exhaust memory, not for policing content, so each sits well above what real
 * events hold: relays commonly cap a whole event at 64 to 512 KiB (NIP-11
 * `max_message_length`), the largest ordinary events are follow lists of a few
 * thousand `p` tags, and a tag rarely has more than a handful of elements.
 */
export const NOSTR_EVENT_LIMITS = {
  /** Characters of `content`. */
  content: 1_000_000,
  /** Tags on one event. */
  tags: 20_000,
  /** Elements in one tag. */
  tagElements: 64,
  /** Characters of one tag element (an `imeta` or a quoted event can be long). */
  tagElement: 65_536,
} as const;
