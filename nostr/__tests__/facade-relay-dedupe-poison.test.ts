import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { createEventVerifier, createNostrDataLayer, type DmEnvelope } from '../src/facade';
import { createRelayPoolConnection, type RawRelayEvent } from '../src/facade/relay';
import { createRelayTier } from './tiersWithVerifier';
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

function wrap(label = 'cipher', createdAt = NOW_SEC - 60): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: createdAt, tags: [['p', VIEWER]], content: label },
    generateSecretKey(),
  ) as StoredEvent;
}

/** The same event with a signature that does not verify: the id still hashes. */
function withBadSignature<T extends { sig: string }>(event: T): T {
  return { ...event, sig: event.sig.replace(/^../, event.sig.startsWith('00') ? '11' : '00') };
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

// The relay read recomputes a profile's id and leaves its signature to the
// verifier that runs before the profile is used. An id is therefore not yet a
// proven event when the read collects it: a copy with the right id and a bad
// signature must not take the place of the valid copy that follows it.
describe('profile read: a copy with a bad signature does not stand in for the valid one', () => {
  const author = generateSecretKey();
  const real = finalizeEvent(
    { kind: 0, created_at: NOW_SEC - 30, tags: [], content: '{"name":"real","lud16":"real@pay.example"}' },
    author,
  );

  test('bad-signature copy first, valid copy second: the profile is cached with its address', async () => {
    const relays = new FilteringRelays([URL]);
    relays.at(URL).silent = true; // the test speaks for the relay
    const { connection } = inbox(relays);
    const layer = createNostrDataLayer({
      tiers: [createRelayTier({ connection, verifier: createEventVerifier({ pause: () => Promise.resolve() }) })],
    });
    const reading = layer.getProfiles({ pubkeys: [real.pubkey], timeoutMs: 500 });
    await settle();
    const { say } = hostile(relays);
    say(withBadSignature(real));
    say(real);
    await vi.advanceTimersByTimeAsync(501);
    expect((await reading)._unsafeUnwrap().profiles[real.pubkey]).toMatchObject({ lud16: 'real@pay.example' });
    expect(layer.cache.getProfile(real.pubkey)).toMatchObject({ lud16: 'real@pay.example', verified: true });
  });

  test('the verifier keeps one copy per id, and only a copy that passed', async () => {
    const verifier = createEventVerifier({ pause: () => Promise.resolve() });
    const bad = withBadSignature(real);
    expect(await verifier.authentic([bad, real, real, bad])).toEqual([real]);
    expect(await verifier.authentic([bad])).toEqual([]);
  });

  test('an exact repeat from a second relay is still collected once', async () => {
    const OTHER = 'wss://second.test';
    const relays = new FilteringRelays([URL, OTHER]);
    relays.at(URL).store(real as StoredEvent);
    relays.at(OTHER).store(real as StoredEvent);
    const connection = createRelayPoolConnection({ relays: [URL, OTHER], WebSocketImpl: relays.Socket, settleMs: 0 });
    const reading = connection.request([{ kinds: [0], authors: [real.pubkey] }], { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(501);
    expect((await reading)._unsafeUnwrap().map((event) => event.id)).toEqual([real.id]);
  });
});

// A relay answers the filter it was sent, dates included. A frame dated
// outside `since`/`until` was not asked for and is dropped before anything
// looks at its id, like a frame of the wrong kind.
describe('a frame outside the dates its filter asked for', () => {
  test('inbox read with `since`: an older wrap the relay sends anyway is not returned', async () => {
    const relays = new FilteringRelays([URL]);
    relays.at(URL).silent = true;
    const { layer } = inbox(relays);
    const since = NOW_SEC - 100;
    const reading = layer.getDmEnvelopes({ viewerPubkey: VIEWER, since, timeoutMs: 1_000 });
    await settle();
    expect(relays.at(URL).filtersAsked()).toEqual([{ kinds: [4, 1059], '#p': [VIEWER], since }]);
    const before = wrap('before', since - 1);
    const at = wrap('at', since);
    const after = wrap('after', since + 50);
    const { say } = hostile(relays);
    say(before);
    say(at);
    say(after);
    await vi.advanceTimersByTimeAsync(1_001);
    const ids = (await reading)._unsafeUnwrap().envelopes.map((e) => e.id);
    expect(ids).toEqual([at.id, after.id]);
  });

  test('a read with `until`: a later event the relay sends anyway is not returned', async () => {
    const relays = new FilteringRelays([URL]);
    relays.at(URL).silent = true;
    const { connection } = inbox(relays);
    const until = NOW_SEC - 100;
    const reading = connection.request([{ kinds: [1059], '#p': [VIEWER], until }], { timeoutMs: 500 });
    await settle();
    const at = wrap('at', until);
    const later = wrap('later', until + 1);
    const { say } = hostile(relays);
    say(later);
    say(at);
    await vi.advanceTimersByTimeAsync(501);
    expect((await reading)._unsafeUnwrap().map((e) => e.id)).toEqual([at.id]);
  });

  test('the live inbox sends no dates, so a wrap of any date is delivered', async () => {
    const relays = new FilteringRelays([URL]);
    const { layer } = inbox(relays);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    expect(relays.at(URL).filtersAsked()).toEqual([{ kinds: [4, 1059], '#p': [VIEWER] }]);
    const old = wrap('two years old', NOW_SEC - 2 * 365 * 24 * 60 * 60);
    relays.at(URL).publish(old);
    expect(received.map((e) => e.id)).toEqual([old.id]);
    stop();
  });
});

// The relay floor returns the whole inbox on every read, and a live
// subscription is sent it again on every redial. Each envelope's signature is
// checked once per connection; a repeat costs a hash. The verdict is reused
// only for the same bytes, so this changes what a read costs and nothing it
// returns (`facade-inbox-as-main.test.ts` compares that with main).
describe('the cost of checking DM envelopes', () => {
  test('two reads and a live subscription over the same inbox check each signature once', async () => {
    const relays = new FilteringRelays([URL]);
    const stored = [wrap('a', NOW_SEC - 10), wrap('b', NOW_SEC - 20), wrap('c', NOW_SEC - 30)];
    const legacy = finalizeEvent(
      { kind: 4, created_at: NOW_SEC - 40, tags: [['p', VIEWER]], content: 'legacy' },
      generateSecretKey(),
    ) as StoredEvent;
    relays.at(URL).store(...stored, legacy);
    let checks = 0;
    const connection = createRelayPoolConnection({
      relays: [URL],
      WebSocketImpl: relays.Socket,
      settleMs: 0,
      verify: (event) => {
        checks += 1;
        return verifyEvent(event);
      },
    });
    const layer = createNostrDataLayer({ tiers: [createRelayTier({ connection })] });
    const read = async () => {
      const reading = layer.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(10);
      return (await reading)._unsafeUnwrap().envelopes.map((e) => e.id).sort();
    };
    const all = [...stored, legacy].map((e) => e.id).sort();
    expect(await read()).toEqual(all);
    expect(checks).toBe(4);
    expect(await read()).toEqual(all);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    expect(received.map((e) => e.id).sort()).toEqual(all);
    expect(checks).toBe(4);
    stop();
  });

  test('a remembered verdict does not pass other content under the same id and signature', async () => {
    const relays = new FilteringRelays([URL]);
    const genuine = wrap('money');
    relays.at(URL).store(genuine);
    const { layer } = inbox(relays);
    const first = layer.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(10);
    expect((await first)._unsafeUnwrap().envelopes.map((e) => e.content)).toEqual(['money']);

    relays.at(URL).silent = true;
    const second = layer.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 500 });
    await settle();
    hostile(relays).say({ ...JSON.parse(JSON.stringify(genuine)), content: 'swapped' });
    await vi.advanceTimersByTimeAsync(501);
    const outcome = await second;
    expect(outcome.isErr() || outcome._unsafeUnwrap().envelopes.length === 0).toBe(true);
  });
});
