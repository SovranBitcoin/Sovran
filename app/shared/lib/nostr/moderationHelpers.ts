import { supersedes } from 'nostr';
import type { NostrEventId, NostrPubkeyHex } from '@/shared/lib/protocolIds';

/** NIP-51 preserves unfamiliar tags and keeps private entries private. */
export type MuteList = {
  id: string;
  /** unix seconds (Nostr created_at); persisted in feed-ignore-store under this name */
  createdAt: number;
  tags: string[][];
  privateTags: string[][];
};

export function isNewerMuteList(next: MuteList, current: MuteList | null): boolean {
  const dated = (list: MuteList) => ({ created_at: list.createdAt, id: list.id });
  return !current || supersedes(dated(next), dated(current));
}

export function mutedValues(list: MuteList | null, type: 'p' | 'e'): string[] {
  if (!list) return [];
  return Array.from(
    new Set(
      list.tags
        .concat(list.privateTags)
        .filter((tag) => tag[0] === type && /^[0-9a-f]{64}$/.test(tag[1] ?? ''))
        .map((tag) => tag[1])
    )
  );
}

export function changeMute(list: MuteList, pubkey: string, blocked: boolean): MuteList {
  const keep = (tag: string[]) => tag[0] !== 'p' || tag[1] !== pubkey;
  if (blocked && mutedValues(list, 'p').includes(pubkey)) return list;
  return {
    id: list.id,
    createdAt: list.createdAt,
    tags: list.tags.filter(keep),
    privateTags: blocked ? list.privateTags.concat([['p', pubkey]]) : list.privateTags.filter(keep),
  };
}

export const REPORT_REASONS = {
  spam: 'Spam',
  nudity: 'Sexual content',
  profanity: 'Harassment or hateful language',
  illegal: 'Illegal content',
  impersonation: 'Impersonation',
  malware: 'Malware',
  other: 'Other abuse',
} as const;
export type ReportReason = keyof typeof REPORT_REASONS;

/** Only public post IDs belong here. Private messages are reported by author. */
export function reportTags(
  pubkey: NostrPubkeyHex,
  reason: ReportReason,
  publicEventId?: NostrEventId
): string[][] {
  if (
    !/^[0-9a-f]{64}$/.test(pubkey) ||
    !Object.hasOwn(REPORT_REASONS, reason) ||
    (publicEventId !== undefined && !/^[0-9a-f]{64}$/.test(publicEventId))
  ) {
    throw new Error('Invalid report target');
  }
  const tags = [['p', pubkey, reason]];
  if (publicEventId) tags.push(['e', publicEventId, reason]);
  return tags;
}

/** Literal, case-insensitive phrase matching; no user-supplied regular expressions. */
export function shouldCensorDm(
  content: string,
  enabled: boolean,
  words: readonly string[]
): boolean {
  if (!enabled) return false;
  const fold = (text: string) => text.normalize('NFKC').toLowerCase();
  const normalized = fold(content);
  return words.some((word) => word.length > 0 && normalized.includes(fold(word)));
}

/** Apply remote replacement without discarding older local blocks or pending local choices. */
export function reconcileBlockedPeople(
  current: string[],
  previous: MuteList | null,
  next: MuteList,
  overrides: Record<string, boolean>,
  max = 5_000
): string[] {
  const previousPeople = new Set(mutedValues(previous, 'p'));
  const people = new Set(current.filter((key) => !previousPeople.has(key)));
  for (const key of mutedValues(next, 'p')) people.add(key);
  for (const [key, blocked] of Object.entries(overrides)) {
    if (blocked) people.add(key);
    else people.delete(key);
  }
  if (people.size <= max) return Array.from(people);
  // Over the saved limit: keep everyone blocked now and a pending local block,
  // then fill the room left in list order. A cap never unblocks anyone.
  const kept = new Set(current.filter((key) => people.has(key)));
  for (const [key, blocked] of Object.entries(overrides)) if (blocked) kept.add(key);
  for (const key of people) {
    if (kept.size >= max) break;
    kept.add(key);
  }
  return Array.from(kept).slice(0, max);
}
