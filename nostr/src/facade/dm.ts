import type { NostrCursor, NostrTier } from '@sovranbitcoin/schemas';
import type { RequestControls } from '../timeout';

// ---------------------------------------------------------------------------
// DM conversation index surface
//
// The facade serves DMs only as an INDEX/ROUTER: it returns the OPAQUE encrypted
// envelopes (NIP-17 gift wraps kind 1059, NIP-04 kind 4 read-only legacy) that
// reference the viewer. Decryption, sender identification, and conversation
// bucketing are CLIENT-only, ABOVE the facade — a NIP-17 wrap hides the real
// sender inside the seal, so no tier can build a sender-keyed conversation list
// or per-peer unread. Tiers are pure transport for opaque envelopes.
//
// Gift-wrap timestamps are randomized into the past, so the relay floor reads
// each relay without a limit and to the end of that relay's own answer. A
// caller may pass `since`, but a relay takes it only once it has itself been
// read in full: until then nothing is known about what it holds.
// ---------------------------------------------------------------------------

export type DmEnvelope = {
  id: string;
  pubkey: string;
  kind: number;
  content: string;
  tags: string[][];
  /** Randomized for gift wraps — display order is the client's job, post-decrypt. */
  createdAtSec: number;
  sig?: string;
};

export type DmEnvelopesRequest = RequestControls & {
  viewerPubkey: string;
  /** Event-time pagination cursor (nagg); ignored by the relay floor. */
  cursor?: NostrCursor;
  /**
   * Inclusive event `created_at` lower bound, for a caller that polls. Applied
   * only to a relay this inbox has already read to its end without one; any
   * other relay is asked for everything. Gift-wrap callers need an overlap.
   */
  since?: number;
  limit?: number;
  refresh?: boolean;
  /** Read only these relays (a retry of the ones a read left incomplete). */
  relays?: readonly string[];
  /**
   * Envelopes from a relay that finished after the read resolved. With it the
   * read hands over what a majority of relays returned and keeps reading the
   * slower ones to their end; without it the read waits for every relay.
   */
  onLateEnvelopes?: (envelopes: DmEnvelope[], relay: { url: string; complete: boolean }) => void;
};

export type DmEnvelopesBundle = {
  envelopes: DmEnvelope[];
  cursor: NostrCursor;
  /**
   * How many wraps the tier sent, counting any left out because they did not
   * parse. A pager that judges "was this page full" by `envelopes.length`
   * would stop at the first page that lost one. Absent: `envelopes.length`.
   */
  received?: number;
  /**
   * Relays that had not reached the end of their answer when the read
   * resolved: offline, slow, or cut by the page cap. Absent from a tier that
   * does not read per relay.
   */
  incompleteRelays?: string[];
};

export type ResolvedDmEnvelopes = {
  tier: NostrTier;
  envelopes: DmEnvelope[];
  cursor: NostrCursor;
  received?: number;
  incompleteRelays?: string[];
};

/** The wrap kinds the index serves: NIP-17 gift wrap + NIP-04 legacy. */
export const DM_ENVELOPE_KINDS = [4, 1059];
