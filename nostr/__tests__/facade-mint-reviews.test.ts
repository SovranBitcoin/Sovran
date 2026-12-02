import { describe, test, expect } from 'vitest';
import { ok, type Result } from 'neverthrow';
import {
  createNostrDataLayer,
  summarizeReviews,
  dedupeByReviewer,
  discoverFromReviews,
  parseReviewEvent,
  type NostrTierStrategy,
  type ResolvedMintReviews,
} from '../src/facade';
import { answered } from '../src/tiers';
import { createRelayTier, type RelayConnection, type RawRelayEvent } from '../src/facade/relay';
import type { NaggError } from '../src/errors';
import { person, signed } from './signedEvents';
import { signedByAnotherKey } from './forgedEvents';

const MINT = 'https://mint.example';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

function review(id: string, pubkey: string, score: string, created_at: number, mint = MINT) {
  return {
    id,
    pubkey,
    kind: 38_000,
    content: `Great mint [${score}/5]`,
    tags: [['k', '38172'], ['u', mint], ['d', 'x']] as string[][],
    created_at,
  };
}

describe('NIP-87 review parsing', () => {
  test('parses k/u tags and the [n/5] score; rejects non-cashu reviews', () => {
    const r = parseReviewEvent({ id: A, pubkey: A, kind: 38_000, content: 'ok [4/5]', tags: [['k', '38172'], ['u', MINT]], created_at: 1 });
    expect(r).toMatchObject({ mintUrl: MINT, score: 4, reviewerPubkey: A });
    // fedimint (k=38173) → not a cashu mint review
    const notCashu = parseReviewEvent({ id: B, pubkey: B, kind: 38_000, content: '[5/5]', tags: [['k', '38173'], ['u', MINT]], created_at: 1 });
    expect(notCashu).toBeNull();
  });

  test('dedupeByReviewer keeps the latest review per reviewer (anti-spam)', () => {
    const summary = summarizeReviews(MINT, [
      review('1'.repeat(64), A, '5', 100),
      review('2'.repeat(64), A, '4', 200), // newer A → wins
      review('3'.repeat(64), B, '3', 150),
    ]);
    const deduped = dedupeByReviewer(summary.reviews);
    expect(deduped).toHaveLength(2);
    expect(deduped.find((r) => r.reviewerPubkey === A)?.score).toBe(4);
  });

  test('summarizeReviews averages deduped scores for the target mint', () => {
    const summary = summarizeReviews(MINT, [
      review('1'.repeat(64), A, '5', 100),
      review('2'.repeat(64), A, '4', 200),
      review('3'.repeat(64), B, '3', 150),
      review('4'.repeat(64), B, '1', 50, 'https://other.mint'), // different mint → excluded
    ]);
    expect(summary.reviewCount).toBe(2);
    expect(summary.averageScore).toBe(3.5); // (4 + 3) / 2
    expect(summary.reviews[0].createdAtSec).toBeGreaterThan(summary.reviews[1].createdAtSec); // newest-first
  });

  test('trailing-slash mint URLs are treated as the same mint', () => {
    const summary = summarizeReviews('https://mint.example/', [review('1'.repeat(64), A, '5', 100)]);
    expect(summary.reviewCount).toBe(1);
  });

  test('discoverFromReviews groups by mint, best-attested first', () => {
    const mints = discoverFromReviews([
      review('1'.repeat(64), A, '5', 100, 'https://m1'),
      review('2'.repeat(64), B, '4', 100, 'https://m1'),
      review('3'.repeat(64), A, '3', 100, 'https://m2'),
    ]);
    expect(mints[0].mintUrl).toBe('https://m1'); // 2 reviews
    expect(mints[0].reviewCount).toBe(2);
  });
});

describe('mint-reviews through the facade', () => {
  function fakeRelay(events: RawRelayEvent[]): RelayConnection {
    return { request: (): Promise<Result<RawRelayEvent[], NaggError>> => Promise.resolve(ok(events)) };
  }

  // A review counts as its reviewer's only when the reviewer signed it.
  const alice = person(1);
  const bob = person(2);
  const AT = 1_700_000_000;
  const reviewBy = (who: typeof alice, score: string, createdAt = AT, mint = MINT) =>
    signed(who, 38_000, `Great mint [${score}/5]`, createdAt, [['k', '38172'], ['u', mint], ['d', 'x']]);
  /** The right id for its fields, and a signature made by someone else's key. */
  const forgedAs = (pubkey: string, score: string, mint = MINT) =>
    signedByAnotherKey(pubkey, person(9), 38_000, `Great mint [${score}/5]`, AT, [
      ['k', '38172'],
      ['u', mint],
      ['d', 'x'],
    ]);

  test('relay floor parses reviews', async () => {
    const layer = createNostrDataLayer({
      tiers: [
        createRelayTier({
          connection: fakeRelay([reviewBy(alice, '4', AT + 100), reviewBy(bob, '3')]),
        }),
      ],
    });

    const result = await layer.getMintReviews({ mintUrl: MINT });
    expect(result.isOk()).toBe(true);
    const out = result._unsafeUnwrap();
    expect(out.tier).toBe('relay');
    expect(out.reviewCount).toBe(2);
    expect(out.averageScore).toBe(3.5);
  });

  test('a review its reviewer did not sign is not counted', async () => {
    const layer = createNostrDataLayer({
      tiers: [
        createRelayTier({
          connection: fakeRelay([
            reviewBy(alice, '2'),
            forgedAs(bob.pubkey, '5'),
            { ...reviewBy(person(3), '5'), sig: '0'.repeat(128) },
          ]),
        }),
      ],
    });

    const out = (await layer.getMintReviews({ mintUrl: MINT }))._unsafeUnwrap();
    expect(out.reviews.map((r) => r.reviewerPubkey)).toEqual([alice.pubkey]);
    expect(out.reviewCount).toBe(1);
    expect(out.averageScore).toBe(2);
  });

  test('forged reviews do not promote a mint in discovery', async () => {
    const forged = Array.from({ length: 5 }, (_, n) => forgedAs(person(20 + n).pubkey, '5', 'https://forged.mint'));
    const layer = createNostrDataLayer({
      tiers: [createRelayTier({ connection: fakeRelay([...forged, reviewBy(alice, '4')]) })],
    });

    const { mints } = (await layer.discoverMints({}))._unsafeUnwrap();
    expect(mints).toEqual([{ mintUrl: MINT, averageScore: 4, reviewCount: 1, favouriteCount: 0 }]);
  });

  test('a later tier adds its reviews to the ones already painted', async () => {
    const tierOf = (tier: 'primal' | 'relay', ...events: RawRelayEvent[]): NostrTierStrategy => ({
      tier,
      getMintReviews: async () => answered(summarizeReviews(MINT, events as never)),
    });
    const complete = new Promise<ResolvedMintReviews>((resolve) => {
      const layer = createNostrDataLayer({
        tiers: [
          tierOf('primal', review('1'.repeat(64), A, '4', 200)),
          tierOf('relay', review('2'.repeat(64), B, '3', 100)),
        ],
      });
      void layer.getMintReviews({
        mintUrl: MINT,
        onUpdate: (resolved) => {
          if (resolved.provenance?.complete) resolve(resolved);
        },
      });
    });
    const merged = await complete;
    expect(merged.reviews.map((r) => r.reviewerPubkey).sort()).toEqual([A, B]);
    expect(merged.reviewCount).toBe(2);
  });
});
