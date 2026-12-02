import { describe, expect, it } from 'vitest';
import { aggregateValue } from '../src/envelope';
import {
  directVertexToProfilesEnvelope,
  sendDirectVertexRequest,
  VERTEX_RELAY_URL,
  type VertexSocketLike,
} from '../src/facade/vertex-direct';
import type { SignedVertexRequest } from '../src/facade/vertex-request';
import { person, signed } from './signedEvents';
import { signedByAnotherKey } from './forgedEvents';

class FakeVertexSocket implements VertexSocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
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
    this.closed = true;
  }

  emit(type: string, event?: unknown): void {
    if (type === 'open') this.readyState = 1;
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

const PUBKEY_A = 'a'.repeat(64);
const PUBKEY_B = 'b'.repeat(64);
// An answer counts only when the service asked signed it: the tests name their
// own service key, and the last ones leave the app's pinned key in place.
const service = person(1);
const stranger = person(2);
const AT = 1_700_000_001;
const answer = (kind: number, tags: string[][], content: string, who = service) =>
  signed(who, kind, content, AT, tags);

function makeSigned(kind: 5312 | 5315 = 5315): SignedVertexRequest {
  return {
    id: '1'.repeat(64),
    pubkey: '2'.repeat(64),
    sig: '3'.repeat(128),
    kind,
    created_at: 1_700_000_000,
    tags:
      kind === 5315
        ? [
            ['param', 'search', 'alice'],
            ['param', 'sort', 'globalPagerank'],
            ['param', 'limit', '10'],
          ]
        : [
            ['param', 'target', PUBKEY_A],
            ['param', 'sort', 'globalPagerank'],
            ['param', 'limit', '10'],
          ],
    content: '',
  };
}

describe('sendDirectVertexRequest', () => {
  it('subscribes before publishing and parses a kind 6315 search response', async () => {
    const socket = new FakeVertexSocket();
    let seenUrl = '';
    const request = makeSigned(5315);

    const promise = sendDirectVertexRequest(request, {
      servicePubkey: service.pubkey,
      createWebSocket: (url) => {
        seenUrl = url;
        return socket;
      },
    });

    socket.emit('open');
    expect(seenUrl).toBe(VERTEX_RELAY_URL);
    expect(socket.sent).toHaveLength(2);
    const reqFrame = JSON.parse(socket.sent[0]);
    const eventFrame = JSON.parse(socket.sent[1]);
    expect(reqFrame[0]).toBe('REQ');
    expect(reqFrame[2]).toEqual({ kinds: [6315, 7000], '#e': [request.id] });
    expect(eventFrame).toEqual(['EVENT', request]);

    const subId = reqFrame[1];
    socket.emit('message', {
      data: JSON.stringify([
        'EVENT',
        subId,
        answer(
          6315,
          [
            ['e', request.id],
            ['nodes', '500000'],
          ],
          JSON.stringify([
            { pubkey: PUBKEY_A, rank: 0.85 },
            { pubkey: PUBKEY_B, rank: '0.42' },
          ])
        ),
      ]),
    });

    const result = await promise;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.kind).toBe('search');
      expect(result.nodes).toBe(500000);
      expect(result.entries).toEqual([
        { pubkey: PUBKEY_A, rank: 0.85, follows: undefined, followers: undefined },
        { pubkey: PUBKEY_B, rank: 0.42, follows: undefined, followers: undefined },
      ]);

      const envelope = directVertexToProfilesEnvelope(result);
      expect(envelope.pubkeys).toEqual([PUBKEY_A, PUBKEY_B]);
      expect(envelope.vertexFresh).toBe(true);
      expect(envelope.providers?.[PUBKEY_A]?.vertex?.score).toBe(0.85);
      expect(envelope.providers?.[PUBKEY_B]?.vertex?.rank).toBe(2);
    }
    expect(socket.closed).toBe(true);
  });

  it('parses kind 6312 profile reputation with follows and followers', async () => {
    const socket = new FakeVertexSocket();
    const request = makeSigned(5312);
    const promise = sendDirectVertexRequest(request, {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });

    socket.emit('open');
    const subId = JSON.parse(socket.sent[0])[1];
    socket.emit('message', {
      data: JSON.stringify([
        'EVENT',
        subId,
        answer(
          6312,
          [['e', request.id]],
          JSON.stringify([
            { pubkey: PUBKEY_A, rank: 0.91, follows: 120, followers: 4500 },
            { pubkey: PUBKEY_B, rank: 0.5 },
          ])
        ),
      ]),
    });

    const result = await promise;
    expect(result.ok).toBe(true);
    if (result.ok) {
      const envelope = directVertexToProfilesEnvelope(result, PUBKEY_A);
      expect(aggregateValue(envelope.aggregates, PUBKEY_A, 'followers')).toBe(4500);
      expect(aggregateValue(envelope.aggregates, PUBKEY_A, 'following')).toBe(120);
      expect(envelope.providers?.[PUBKEY_A]?.vertex?.score).toBe(0.91);
    }
  });

  it('maps kind 7000 payment-required to insufficient_credits', async () => {
    const socket = new FakeVertexSocket();
    const request = makeSigned(5315);
    const promise = sendDirectVertexRequest(request, {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });

    socket.emit('open');
    const subId = JSON.parse(socket.sent[0])[1];
    socket.emit('message', {
      data: JSON.stringify([
        'EVENT',
        subId,
        answer(
          7000,
          [
            ['e', request.id],
            ['status', 'payment-required', 'not enough credits'],
          ],
          ''
        ),
      ]),
    });

    const result = await promise;
    expect(result).toEqual({
      ok: false,
      reason: 'insufficient_credits',
      message: 'not enough credits',
    });
  });

  it('maps OK false rejection to rejected or insufficient_credits', async () => {
    const socket = new FakeVertexSocket();
    const request = makeSigned(5315);
    const promise = sendDirectVertexRequest(request, {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });

    socket.emit('open');
    socket.emit('message', {
      data: JSON.stringify(['OK', request.id, false, 'insufficient credit balance']),
    });

    const result = await promise;
    expect(result).toEqual({
      ok: false,
      reason: 'insufficient_credits',
      message: 'insufficient credit balance',
    });
  });

  it.each([
    ['auth-required: sign in first', 'rejected'],
    ['restricted: payment required', 'insufficient_credits'],
    // A temporary limit is not exhausted credits, so it must not block the day's lookups.
    ['rate-limited: subscription quota exceeded', 'rejected'],
  ] as const)('finishes at once on a CLOSED %s for its subscription', async (message, reason) => {
    const socket = new FakeVertexSocket();
    const promise = sendDirectVertexRequest(makeSigned(5315), {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify(['CLOSED', 'another-sub', 'error: other']) });
    socket.emit('message', {
      data: JSON.stringify(['CLOSED', JSON.parse(socket.sent[0])[1], message]),
    });

    expect(await promise).toEqual({ ok: false, reason, message });
  });

  it('aborts cleanly when signal fires', async () => {
    const socket = new FakeVertexSocket();
    const controller = new AbortController();
    const promise = sendDirectVertexRequest(makeSigned(5315), {
      signal: controller.signal,
      createWebSocket: () => socket,
    });
    socket.emit('open');
    controller.abort();
    const result = await promise;
    expect(result).toEqual({ ok: false, reason: 'timeout', message: 'aborted' });
    expect(socket.closed).toBe(true);
  });

  const ranking = (who = service) =>
    answer(6315, [['e', '1'.repeat(64)]], JSON.stringify([{ pubkey: PUBKEY_A, rank: 0.85 }]), who);
  const frame = (socket: FakeVertexSocket, event: unknown) =>
    socket.emit('message', { data: JSON.stringify(['EVENT', JSON.parse(socket.sent[0])[1], event]) });

  it('ignores an answer and an error signed by any key but the service asked', async () => {
    const socket = new FakeVertexSocket();
    const promise = sendDirectVertexRequest(makeSigned(5315), {
      servicePubkey: service.pubkey,
      createWebSocket: () => socket,
    });
    socket.emit('open');

    frame(
      socket,
      answer(7000, [['e', '1'.repeat(64)], ['status', 'payment-required', 'no credits']], '', stranger)
    );
    frame(socket, answer(6315, [['e', '1'.repeat(64)]], JSON.stringify([{ pubkey: PUBKEY_B, rank: 1 }]), stranger));
    frame(socket, ranking());

    const result = await promise;
    expect(result.ok && result.entries.map((entry) => entry.pubkey)).toEqual([PUBKEY_A]);
  });

  it("ignores an answer under the service's key that the service did not sign", async () => {
    const socket = new FakeVertexSocket();
    const promise = sendDirectVertexRequest(makeSigned(5315), {
      servicePubkey: service.pubkey,
      timeoutMs: 20,
      createWebSocket: () => socket,
    });
    socket.emit('open');

    frame(
      socket,
      signedByAnotherKey(service.pubkey, stranger, 6315, JSON.stringify([{ pubkey: PUBKEY_B, rank: 1 }]), AT, [
        ['e', '1'.repeat(64)],
      ])
    );

    expect(await promise).toEqual({ ok: false, reason: 'timeout', message: 'vertex request timed out' });
  });

  it("takes an answer only from Vertex's own key unless given another", async () => {
    const socket = new FakeVertexSocket();
    const promise = sendDirectVertexRequest(makeSigned(5315), {
      timeoutMs: 20,
      createWebSocket: () => socket,
    });
    socket.emit('open');

    frame(socket, ranking());

    expect(await promise).toEqual({ ok: false, reason: 'timeout', message: 'vertex request timed out' });
  });
});

describe('directVertexToProfilesEnvelope', () => {
  it('takes a pubkey listed twice from its first position', () => {
    const envelope = directVertexToProfilesEnvelope({
      ok: true,
      kind: 'search',
      fetchedAt: AT,
      entries: [
        { pubkey: PUBKEY_A, rank: 0.9, followers: 10 },
        { pubkey: PUBKEY_A, rank: 0.1, followers: 99 },
        { pubkey: PUBKEY_B, rank: 0.5 },
      ],
    });
    expect(envelope.pubkeys).toEqual([PUBKEY_A, PUBKEY_B]);
    expect(envelope.providers[PUBKEY_A]?.vertex).toEqual({ score: 0.9, rank: 1, fetchedAt: AT });
    expect(envelope.providers[PUBKEY_B]?.vertex).toEqual({ score: 0.5, rank: 2, fetchedAt: AT });
    expect(aggregateValue(envelope.aggregates, PUBKEY_A, 'followers')).toBe(10);
  });
});
