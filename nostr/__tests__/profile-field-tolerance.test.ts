import { describe, expect, test } from 'vitest';

import { NaggIdentitiesSchema, parseProfileMetadata } from '../src/envelope';
import { PrimalUserProfileContent } from '../src/facade/primal/schemas';
import { sendDirectVertexRequest, type VertexSocketLike } from '../src/facade/vertex-direct';
import type { SignedVertexRequest } from '../src/facade/vertex-request';
import { person, signed } from './signedEvents';

// One odd field in a profile reads as absent; the rest of the profile stays.

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const identity = (pubkey: string, profile: Record<string, unknown>) => ({ pubkey, profile });

describe('a nagg identity', () => {
  test('a null name reads as absent and the picture stays', () => {
    const out = NaggIdentitiesSchema.parse({
      [A]: identity(A, { name: null, picture: 'https://p' }),
    });
    expect(out[A]?.profile).toEqual({ picture: 'https://p' });
  });

  test('an oversized field reads as absent and the rest of the profile stays', () => {
    const out = NaggIdentitiesSchema.parse({
      [A]: identity(A, { name: 'alice', about: 'x'.repeat(4097), nip05Valid: 'yes' }),
    });
    expect(out[A]?.profile).toEqual({ name: 'alice' });
  });

  test('an over-long key drops that entry, not the whole map', () => {
    const r = NaggIdentitiesSchema.safeParse({
      ['c'.repeat(65)]: identity(A, { name: 'odd' }),
      [B]: identity(B, { name: 'bob' }),
    });
    expect(r.success).toBe(true);
    expect(Object.keys(r.success ? r.data : {})).toEqual([B]);
  });

  test('fields nagg adds later are not carried along', () => {
    const out = NaggIdentitiesSchema.parse({
      [A]: {
        ...identity(A, { name: 'alice', blob: 'x'.repeat(10_000) }),
        extra: 'x'.repeat(10_000),
      },
    });
    expect(out[A]?.profile).toEqual({ name: 'alice' });
    expect(out[A]).not.toHaveProperty('extra');
  });
});

describe('a kind-0 read off a relay', () => {
  test('a field over the nagg ceiling reads as absent; the others stay', () => {
    expect(
      parseProfileMetadata(JSON.stringify({ name: 'alice', about: 'x'.repeat(4097), picture: 'p' }))
    ).toEqual({ name: 'alice', picture: 'p' });
  });

  test('a field at the ceiling is kept', () => {
    expect(parseProfileMetadata(JSON.stringify({ about: 'x'.repeat(4096) }))?.about).toHaveLength(
      4096
    );
  });
});

describe('Primal profile stats', () => {
  test('a count sent as text reads as absent; the other counts stay', () => {
    expect(
      PrimalUserProfileContent.parse({ follows_count: '12', followers_count: 40, note_count: 3 })
    ).toEqual({ followers_count: 40, note_count: 3 });
  });

  test('a negative or fractional count or join time reads as absent', () => {
    expect(
      PrimalUserProfileContent.parse({
        follows_count: -5,
        followers_count: 12.7,
        note_count: 9,
        time_joined: -1,
      })
    ).toEqual({ note_count: 9 });
  });

  test('a null join time reads as absent', () => {
    expect(PrimalUserProfileContent.parse({ time_joined: null }).time_joined).toBeUndefined();
  });
});

describe('a Vertex answer', () => {
  class Socket implements VertexSocketLike {
    readyState = 0;
    sent: string[] = [];
    private listeners = new Map<string, Set<(event: unknown) => void>>();
    addEventListener(type: string, listener: (event: unknown) => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.readyState = 3;
    }
    emit(type: string, event?: unknown): void {
      if (type === 'open') this.readyState = 1;
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    }
  }

  const service = person(1);
  const request: SignedVertexRequest = {
    id: '1'.repeat(64),
    pubkey: '2'.repeat(64),
    sig: '3'.repeat(128),
    kind: 5315,
    created_at: 1_700_000_000,
    tags: [['param', 'search', 'alice']],
    content: '',
  };

  async function answer(tags: string[][], entries: unknown[]) {
    const socket = new Socket();
    const promise = sendDirectVertexRequest(request, {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });
    socket.emit('open');
    const subId = JSON.parse(socket.sent[0])[1];
    const event = signed(service, 6315, JSON.stringify(entries), 1_700_000_001, [
      ['e', request.id],
      ...tags,
    ]);
    socket.emit('message', { data: JSON.stringify(['EVENT', subId, event]) });
    return promise;
  }

  test('an empty or blank rank is not read as a zero score', async () => {
    for (const rank of ['', '   ']) {
      const result = await answer([], [{ pubkey: A, rank }]);
      expect(result.ok).toBe(false);
    }
  });

  test('an empty node count reads as absent', async () => {
    const result = await answer([['nodes', '']], [{ pubkey: A, rank: 0.5 }]);
    expect(result.ok && result.nodes).toBeUndefined();
  });
});
