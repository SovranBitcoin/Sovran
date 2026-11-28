import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createNostrDataLayer, type DmEnvelope } from '../src/facade';
import { createRelayPoolConnection, createRelayTier, type RawRelayEvent } from '../src/facade/relay';
import { FilteringRelays, settle, type StoredEvent } from './filteringRelay';

// ---------------------------------------------------------------------------
// The inbox asks for legacy kind 4 beside gift wraps (kind 1059) and dedupes
// both by event id. A relay is not trusted: a frame is only as good as its id
// recomputed from its own fields, and (for a DM kind) its signature. A frame
// that fails either must never occupy an id, or the genuine wrap that follows
// under the same id is taken for a duplicate and the ecash inside is skipped.
// ---------------------------------------------------------------------------

const NOW_SEC = 1_800_000_000;
const viewerKey = generateSecretKey();
const VIEWER = getPublicKey(viewerKey);
const URL = 'wss://hostile.test';

function wrap(label = 'cipher'): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: NOW_SEC - 60, tags: [['p', VIEWER]], content: label },
    generateSecretKey(),
  ) as StoredEvent;
}

/** The first socket's way to say anything it likes on a subscription. */
function hostile(relays: FilteringRelays) {
  const relay = relays.at(URL);
  const socket = [...relay.sockets][0] as unknown as { emit(frame: unknown[]): void };
  const subId = relay.reqs.at(-1)![0] as string;
  return { say: (event: unknown) => socket.emit(['EVENT', subId, event]), relay };
}

function inbox(relays: FilteringRelays) {
  const connection = createRelayPoolConnection({
    relays: [URL],
    WebSocketImpl: relays.Socket,
    settleMs: 0,
  });
  return { connection, layer: createNostrDataLayer({ tiers: [createRelayTier({ connection })] }) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_SEC * 1000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('live inbox: an id is taken only by an event that proved it', () => {
  test('an unsigned kind-4 frame carrying a genuine wrap’s id does not hide the wrap', async () => {
    const relays = new FilteringRelays([URL]);
    const { layer } = inbox(relays);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    const genuine = wrap();
    const { say } = hostile(relays);
    // Same id, kind 4, no signature worth the name: nothing checks kind 4.
    say({ ...genuine, kind: 4, content: 'not-the-wrap', sig: '00'.repeat(64) });
    say(genuine);
    expect(received.map((e) => [e.id, e.kind])).toEqual([[genuine.id, 1059]]);
    stop();
  });

  test('a correctly hashed kind 4 with a bad signature is refused and occupies nothing', async () => {
    const relays = new FilteringRelays([URL]);
    const { layer } = inbox(relays);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    const real = finalizeEvent(
      { kind: 4, created_at: NOW_SEC - 30, tags: [['p', VIEWER]], content: 'legacy' },
      generateSecretKey(),
    );
    const { say } = hostile(relays);
    say({ ...real, sig: real.sig.replace(/^../, real.sig.startsWith('00') ? '11' : '00') });
    expect(received).toHaveLength(0);
    say(real);
    expect(received.map((e) => e.id)).toEqual([real.id]);
    stop();
  });

  test('an event of a kind the subscription did not ask for is dropped, valid or not', async () => {
    const relays = new FilteringRelays([URL]);
    const { layer } = inbox(relays);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    const note = finalizeEvent(
      { kind: 1, created_at: NOW_SEC - 30, tags: [['p', VIEWER]], content: 'a note' },
      generateSecretKey(),
    );
    hostile(relays).say(note);
    expect(received).toHaveLength(0);
    stop();
  });

  test('a wrap addressed to someone else is dropped: the relay answers the filter, not the other way round', async () => {
    const relays = new FilteringRelays([URL]);
    const { layer } = inbox(relays);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    const elsewhere = finalizeEvent(
      { kind: 1059, created_at: NOW_SEC - 30, tags: [['p', 'f'.repeat(64)]], content: 'x' },
      generateSecretKey(),
    );
    hostile(relays).say(elsewhere);
    expect(received).toHaveLength(0);
    stop();
  });
});

describe('inbox read: the same rule', () => {
  test('a kind-4 frame under a wrap’s id, sent first, does not replace the wrap in the read', async () => {
    const relays = new FilteringRelays([URL]);
    const genuine = wrap('money');
    const relay = relays.at(URL);
    relay.silent = true; // the test speaks for the relay
    const { layer } = inbox(relays);
    const reading = layer.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 1_000 });
    await settle();
    const { say } = hostile(relays);
    say({ ...genuine, kind: 4, content: 'not-the-wrap', sig: '00'.repeat(64) });
    say(genuine);
    await vi.advanceTimersByTimeAsync(1_001);
    const envelopes = (await reading)._unsafeUnwrap().envelopes;
    expect(envelopes.map((e) => [e.id, e.kind, e.content])).toEqual([[genuine.id, 1059, 'money']]);
  });
});

describe('every relay read: an event is what its own fields hash to', () => {
  test('a kind-0 whose id does not match its content is not returned', async () => {
    const relays = new FilteringRelays([URL]);
    const author = generateSecretKey();
    const real = finalizeEvent(
      { kind: 0, created_at: NOW_SEC - 30, tags: [], content: '{"name":"real"}' },
      author,
    );
    relays.at(URL).silent = true;
    const { connection } = inbox(relays);
    const reading = connection.request([{ kinds: [0], authors: [real.pubkey] }], { timeoutMs: 500 });
    await settle();
    const { say } = hostile(relays);
    say({ ...real, content: '{"name":"forged","lud16":"thief@evil.test"}' });
    say(real);
    await vi.advanceTimersByTimeAsync(501);
    const events: RawRelayEvent[] = (await reading)._unsafeUnwrap();
    expect(events.map((e) => e.content)).toEqual(['{"name":"real"}']);
  });

  test('a kind-0 by an author nobody asked for is not returned', async () => {
    const relays = new FilteringRelays([URL]);
    const asked = getPublicKey(generateSecretKey());
    const other = finalizeEvent(
      { kind: 0, created_at: NOW_SEC - 30, tags: [], content: '{"name":"someone else"}' },
      generateSecretKey(),
    );
    relays.at(URL).silent = true;
    const { connection } = inbox(relays);
    const reading = connection.request([{ kinds: [0], authors: [asked] }], { timeoutMs: 500 });
    await settle();
    hostile(relays).say(other);
    await vi.advanceTimersByTimeAsync(501);
    expect((await reading).isErr() || (await reading)._unsafeUnwrap().length === 0).toBe(true);
  });
});
