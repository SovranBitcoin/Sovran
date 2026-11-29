import { describe, expect, test } from 'vitest';
import { aggregateValue, type NaggAggregates } from '../src/envelope';
import { searchHitsFromEnvelope } from '../src/facade/search';
import { directVertexToProfilesEnvelope } from '../src/facade/vertex-direct';

const PUBKEY = 'e'.repeat(64);
const VIEWER = '2'.repeat(64);
const UNKNOWN = 'b'.repeat(64);

describe('aggregate accessors', () => {
  const aggregates: NaggAggregates = {
    [PUBKEY]: {
      k3_p_latest: { actors: 163 },
      k3_author_latest: { sources: 99 },
    },
  };

  test('maps friendly names to rule metrics', () => {
    expect(aggregateValue(aggregates, PUBKEY, 'followers')).toBe(163);
    expect(aggregateValue(aggregates, PUBKEY, 'following')).toBe(99);
  });

  test('a count that is not there is undefined, not zero', () => {
    expect(aggregateValue(aggregates, UNKNOWN, 'followers')).toBeUndefined();
  });
});

test('search hits keep the Vertex order and join its figures; an unknown count is null', () => {
  const hits = searchHitsFromEnvelope(
    directVertexToProfilesEnvelope({
      ok: true,
      kind: 'search',
      fetchedAt: 1_700_000_000,
      entries: [
        { pubkey: PUBKEY, rank: 0.9, followers: 42, follows: 7 },
        { pubkey: VIEWER, rank: 0.1 },
      ],
    }),
  );
  expect(hits).toEqual([
    {
      pubkey: PUBKEY,
      metadata: {},
      vertexFetchedAt: 1_700_000_000,
      vertexFresh: true,
      rank: 1,
      score: 0.9,
      followers: 42,
      follows: 7,
    },
    {
      pubkey: VIEWER,
      metadata: {},
      vertexFetchedAt: 1_700_000_000,
      vertexFresh: true,
      rank: 2,
      score: 0.1,
      followers: null,
      follows: null,
    },
  ]);
});
