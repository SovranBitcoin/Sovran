// ---------------------------------------------------------------------------
// Which of two replaceable events stands (NIP-01)
//
// The newer one, and when both were made in the same second the one with the
// lower id. Without the second half, two devices that saw the same pair in a
// different order would each keep a different one.
// ---------------------------------------------------------------------------

type Replaceable = { created_at: number; id: string };

/** True when `candidate` replaces `current`. */
export function supersedes(candidate: Replaceable, current: Replaceable): boolean {
  return (
    candidate.created_at > current.created_at ||
    (candidate.created_at === current.created_at && candidate.id < current.id)
  );
}

/** What is kept of a replaceable event once its fields are parsed out: its date and, where known, its id. */
export type EventStamp = { createdAt: number; id?: string | undefined };

/**
 * `supersedes` for parsed records, whose event id may not be known (a profile
 * restored from disk carries its date and no id). At the same second the lower
 * id stands; an event whose id is known stands over a record whose id is not,
 * so the record learns it and every later comparison is the NIP-01 one; with
 * neither known, or the same event twice, what is held stays.
 */
export function stampSupersedes(candidate: EventStamp, current: EventStamp): boolean {
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
  if (candidate.id === undefined) return false;
  return current.id === undefined || candidate.id < current.id;
}
