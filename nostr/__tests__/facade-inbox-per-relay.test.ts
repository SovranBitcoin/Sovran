import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { createNostrDataLayer, type DmEnvelope } from '../src/facade';
import { createRelayPoolConnection, createRelayTier } from '../src/facade/relay';
import { FilteringRelays, settle, type StoredEvent } from './filteringRelay';

// ---------------------------------------------------------------------------
// The gift-wrap inbox is money: a wrap a filter leaves out is ecash that never
// arrives. These tests run the real relay tier against relays that ENFORCE
// `since`, `until`, `kinds`, `#p` and `limit`, so a narrowed REQ really loses
// the wrap it excludes.
//
// A gift wrap's `created_at` says nothing about when a relay RECEIVED it: the
// sender backdates it (NIP-59), may publish it days later, and relays copy
// events to each other late. So no `since` derived from dates already seen can
// be shown to cover what a relay holds, and a relay is only "read" when it
// itself reached the end of its own answer.
// ---------------------------------------------------------------------------

const NOW_SEC = 1_800_000_000;
const DAY = 24 * 60 * 60;
const viewerKey = generateSecretKey();
const VIEWER = getPublicKey(viewerKey);

function wrap(createdAt: number, label = 'cipher'): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: createdAt, tags: [['p', VIEWER]], content: `${label}-${createdAt}` },
    generateSecretKey(),
  ) as StoredEvent;
}

function inboxOver(
  relays: FilteringRelays,
  urls: string[],
  verify: (event: Parameters<typeof verifyEvent>[0]) => boolean = verifyEvent,
) {
  const connection = createRelayPoolConnection({
    relays: urls,
    WebSocketImpl: relays.Socket,
    settleMs: 0,
    verify,
  });
  return createNostrDataLayer({ tiers: [createRelayTier({ connection })] });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_SEC * 1000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('live inbox subscription', () => {
  test('a wrap an older date was stored under while the socket was down arrives on reconnect', async () => {
    const relays = new FilteringRelays(['wss://a.test']);
    const a = relays.at('wss://a.test');
    a.store(wrap(NOW_SEC - 100), wrap(NOW_SEC - 200));
    const inbox = inboxOver(relays, ['wss://a.test']);
    const received: DmEnvelope[] = [];
    const stop = inbox.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    expect(received).toHaveLength(2);

    // The socket drops. While it is down the relay stores a wrap dated five
    // days ago: built offline and published late, or copied from another relay.
    a.dropSockets();
    const late = wrap(NOW_SEC - 5 * DAY, 'late');
    a.store(late);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();

    expect(received.map((e) => e.id)).toContain(late.id);
    // Every attach asks for the whole inbox, as `main` did: no date bound.
    for (const filter of a.filtersAsked()) {
      expect('since' in filter).toBe(false);
      expect('limit' in filter).toBe(false);
    }
    stop();
  });

  test('a replayed inbox costs no signature check for wraps already delivered', async () => {
    const relays = new FilteringRelays(['wss://a.test']);
    const a = relays.at('wss://a.test');
    a.store(...Array.from({ length: 20 }, (_, i) => wrap(NOW_SEC - 100 - i)));
    const verify = vi.fn((event: Parameters<typeof verifyEvent>[0]) => verifyEvent({ ...event }));
    const inbox = inboxOver(relays, ['wss://a.test'], verify);
    const received: DmEnvelope[] = [];
    const stop = inbox.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    expect(verify).toHaveBeenCalledTimes(20);
    a.dropSockets();
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    // The relay sent all twenty again; none was verified or delivered twice.
    expect(a.reqs).toHaveLength(2);
    expect(verify).toHaveBeenCalledTimes(20);
    expect(received).toHaveLength(20);
    stop();
  });
});

describe('inbox read', () => {
  test('the relay holding the only copy is read to its end even when a majority answered first', async () => {
    const urls = ['wss://a.test', 'wss://b.test', 'wss://c.test'];
    const relays = new FilteringRelays(urls);
    const shared = wrap(NOW_SEC - 50);
    relays.at('wss://a.test').store(shared);
    relays.at('wss://b.test').store(shared);
    const only = wrap(NOW_SEC - 60, 'only-on-c');
    const c = relays.at('wss://c.test');
    c.store(shared, only);
    c.slowMs = 400;
    const inbox = inboxOver(relays, urls);

    const late: DmEnvelope[] = [];
    const reading = inbox.getDmEnvelopes({
      viewerPubkey: VIEWER,
      onLateEnvelopes: (envelopes) => late.push(...envelopes),
    });
    await settle();
    await vi.advanceTimersByTimeAsync(1);
    const first = (await reading)._unsafeUnwrap();
    // Two of three answered: the read hands over what is in hand, and says
    // which relay is still owed.
    expect(first.envelopes.map((e) => e.id)).toEqual([shared.id]);
    expect(first.incompleteRelays).toEqual(['wss://c.test']);

    await vi.advanceTimersByTimeAsync(500);
    expect(late.map((e) => e.id)).toEqual([only.id]);
    // The slow relay was never cut off: it got one REQ and no CLOSE before EOSE.
    expect(c.reqs).toHaveLength(1);
  });

  test('without a late-envelope handler the read waits for every relay', async () => {
    const urls = ['wss://a.test', 'wss://b.test', 'wss://c.test'];
    const relays = new FilteringRelays(urls);
    const only = wrap(NOW_SEC - 60, 'only-on-c');
    relays.at('wss://c.test').store(only);
    relays.at('wss://c.test').slowMs = 400;
    const inbox = inboxOver(relays, urls);
    let done = false;
    const reading = inbox.getDmEnvelopes({ viewerPubkey: VIEWER }).then((result) => {
      done = true;
      return result;
    });
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    const result = (await reading)._unsafeUnwrap();
    expect(result.envelopes.map((e) => e.id)).toEqual([only.id]);
    expect(result.incompleteRelays).toEqual([]);
  });

  test('a relay that did not answer is reported, and is asked for the whole inbox when it returns', async () => {
    const urls = ['wss://a.test', 'wss://b.test'];
    const relays = new FilteringRelays(urls);
    const a = relays.at('wss://a.test');
    const b = relays.at('wss://b.test');
    const recent = wrap(NOW_SEC - 50);
    a.store(recent);
    const old = wrap(NOW_SEC - 30 * DAY, 'only-on-b');
    b.store(old);
    b.offline = true;
    const inbox = inboxOver(relays, urls);

    const first = (await readNow(inbox, {}))._unsafeUnwrap();
    expect(first.envelopes.map((e) => e.id)).toEqual([recent.id]);
    expect(first.incompleteRelays).toEqual(['wss://b.test']);

    // A windowed read (the payment-request poll) while the relay is back: the
    // relay that was read in full takes the window, the one that never was is
    // asked for everything, so the month-old wrap only it holds is found.
    b.offline = false;
    const windowed = (await readNow(inbox, { since: NOW_SEC - 2 * DAY }))._unsafeUnwrap();
    expect(windowed.envelopes.map((e) => e.id).sort()).toEqual([recent.id, old.id].sort());
    expect(a.filtersAsked().at(-1)).toMatchObject({ since: NOW_SEC - 2 * DAY });
    expect('since' in b.filtersAsked().at(-1)!).toBe(false);
    expect(windowed.incompleteRelays).toEqual([]);

    // Now both have been read to the end, both take the window.
    await readNow(inbox, { since: NOW_SEC - 2 * DAY });
    expect(b.filtersAsked().at(-1)).toMatchObject({ since: NOW_SEC - 2 * DAY });
  });

  test('a full read that a relay misses puts that relay back to unbounded reads', async () => {
    const urls = ['wss://a.test'];
    const relays = new FilteringRelays(urls);
    const a = relays.at('wss://a.test');
    a.store(wrap(NOW_SEC - 50));
    const inbox = inboxOver(relays, urls);
    await readNow(inbox, {});
    a.offline = true;
    a.dropSockets();
    await vi.advanceTimersByTimeAsync(10_000);
    const missed = await readNow(inbox, {});
    expect(missed.isErr()).toBe(true);
    a.offline = false;
    await readNow(inbox, { since: NOW_SEC - 2 * DAY });
    expect('since' in a.filtersAsked().at(-1)!).toBe(false);
  });

  test('a page cut by the relay’s own cap is followed to the end of the inbox', async () => {
    const relays = new FilteringRelays(['wss://a.test']);
    const a = relays.at('wss://a.test');
    a.defaultLimit = 100;
    const all = Array.from({ length: 250 }, (_, i) => wrap(NOW_SEC - 10 - i));
    a.store(...all);
    const inbox = inboxOver(relays, ['wss://a.test']);
    const result = (await readNow(inbox, {}))._unsafeUnwrap();
    expect(result.envelopes).toHaveLength(250);
    expect(result.incompleteRelays).toEqual([]);
    // First page as `main` asked for it (no bound at all); the rest by `until`.
    const [firstPage, ...rest] = a.filtersAsked();
    expect(firstPage).toEqual({ kinds: [4, 1059], '#p': [VIEWER] });
    expect(rest.length).toBeGreaterThan(0);
    for (const filter of rest) expect(typeof filter.until).toBe('number');
  });

  test('a small inbox is one request per relay: no second page is asked for', async () => {
    const relays = new FilteringRelays(['wss://a.test']);
    const a = relays.at('wss://a.test');
    a.store(...Array.from({ length: 12 }, (_, i) => wrap(NOW_SEC - 10 - i)));
    const inbox = inboxOver(relays, ['wss://a.test']);
    const result = (await readNow(inbox, {}))._unsafeUnwrap();
    expect(result.envelopes).toHaveLength(12);
    expect(a.reqs).toHaveLength(1);
  });

  test('a second read of the same inbox verifies nothing', async () => {
    const relays = new FilteringRelays(['wss://a.test', 'wss://b.test']);
    const stored = Array.from({ length: 30 }, (_, i) => wrap(NOW_SEC - 10 - i));
    relays.at('wss://a.test').store(...stored);
    relays.at('wss://b.test').store(...stored);
    const verify = vi.fn((event: Parameters<typeof verifyEvent>[0]) => verifyEvent({ ...event }));
    const inbox = inboxOver(relays, ['wss://a.test', 'wss://b.test'], verify);
    expect((await readNow(inbox, {}))._unsafeUnwrap().envelopes).toHaveLength(30);
    expect(verify).toHaveBeenCalledTimes(30);
    expect((await readNow(inbox, {}))._unsafeUnwrap().envelopes).toHaveLength(30);
    expect(verify).toHaveBeenCalledTimes(30);
  });
});

async function readNow(
  inbox: ReturnType<typeof inboxOver>,
  request: { since?: number },
): ReturnType<ReturnType<typeof inboxOver>['getDmEnvelopes']> {
  const reading = inbox.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 5_000, ...request });
  await settle();
  await vi.advanceTimersByTimeAsync(5_001);
  return reading;
}

// A NIP-17 sender delivers to the relays in the RECIPIENT's kind 10050 list
// (NIP-17 "Publishing"). An inbox that reads a fixed default set never sees a
// wrap sent only to the user's own DM relays.
describe('an inbox whose relays are not only the defaults', () => {
  const DEFAULTS = ['wss://default-a.test', 'wss://default-b.test'];
  const CUSTOM = 'wss://my-dm-relay.test';

  function growingInbox(relays: FilteringRelays, initial: string[]) {
    let current = [...initial];
    const listeners = new Set<() => void>();
    const connection = createRelayPoolConnection({
      relays: DEFAULTS,
      WebSocketImpl: relays.Socket,
      settleMs: 0,
    });
    const layer = createNostrDataLayer({
      tiers: [
        createRelayTier({
          connection,
          inboxRelays: {
            current: () => current,
            subscribe: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
        }),
      ],
    });
    const add = (url: string) => {
      current = [...current, url];
      for (const listener of listeners) listener();
    };
    return { layer, add };
  }

  test('a wrap delivered only to the user’s own DM relay is read', async () => {
    const relays = new FilteringRelays([...DEFAULTS, CUSTOM]);
    const only = wrap(NOW_SEC - 30, 'only-on-custom');
    relays.at(CUSTOM).store(only);
    const { layer } = growingInbox(relays, [...DEFAULTS, CUSTOM]);
    const result = (await readNow(layer, {}))._unsafeUnwrap();
    expect(result.envelopes.map((e) => e.id)).toEqual([only.id]);
    expect(relays.at(CUSTOM).reqs).toHaveLength(1);
  });

  test('and arrives live on it', async () => {
    const relays = new FilteringRelays([...DEFAULTS, CUSTOM]);
    const { layer } = growingInbox(relays, [...DEFAULTS, CUSTOM]);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    const paid = wrap(NOW_SEC - 5, 'paid-on-custom');
    relays.at(CUSTOM).publish(paid);
    expect(received.map((e) => e.id)).toEqual([paid.id]);
    stop();
  });

  test('a relay learnt later is attached to the live subscription with an unbounded first REQ', async () => {
    const relays = new FilteringRelays([...DEFAULTS, CUSTOM]);
    const waiting = wrap(NOW_SEC - 20 * DAY, 'old-on-custom');
    relays.at(CUSTOM).store(waiting);
    const { layer, add } = growingInbox(relays, DEFAULTS);
    const received: DmEnvelope[] = [];
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, (e) => received.push(e));
    await settle();
    expect(received).toHaveLength(0);
    expect(relays.at(CUSTOM).reqs).toHaveLength(0);

    // The user's kind 10050 list arrives and names it.
    add(CUSTOM);
    await settle();
    expect(received.map((e) => e.id)).toEqual([waiting.id]);
    expect(relays.at(CUSTOM).filtersAsked()).toEqual([{ kinds: [4, 1059], '#p': [VIEWER] }]);
    // Naming it twice attaches nothing more.
    add(CUSTOM);
    await settle();
    expect(relays.at(CUSTOM).reqs).toHaveLength(1);
    stop();
  });

  test('a relay learnt later gets a full read while the relays already read take the window', async () => {
    const relays = new FilteringRelays([...DEFAULTS, CUSTOM]);
    const recent = wrap(NOW_SEC - 50);
    for (const url of DEFAULTS) relays.at(url).store(recent);
    const old = wrap(NOW_SEC - 20 * DAY, 'old-on-custom');
    relays.at(CUSTOM).store(old);
    const { layer, add } = growingInbox(relays, DEFAULTS);
    await readNow(layer, {});
    add(CUSTOM);
    const windowed = (await readNow(layer, { since: NOW_SEC - 2 * DAY }))._unsafeUnwrap();
    expect(windowed.envelopes.map((e) => e.id).sort()).toEqual([recent.id, old.id].sort());
    expect('since' in relays.at(CUSTOM).filtersAsked().at(-1)!).toBe(false);
    for (const url of DEFAULTS) {
      expect(relays.at(url).filtersAsked().at(-1)).toMatchObject({ since: NOW_SEC - 2 * DAY });
    }
  });

  test('stopping the subscription stops watching the relay set', async () => {
    const relays = new FilteringRelays([...DEFAULTS, CUSTOM]);
    const { layer, add } = growingInbox(relays, DEFAULTS);
    const stop = layer.subscribeDmEnvelopes({ viewerPubkey: VIEWER }, () => {});
    await settle();
    stop();
    add(CUSTOM);
    await settle();
    expect(relays.at(CUSTOM).reqs).toHaveLength(0);
  });
});
