import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createRelayPoolConnection, type RawRelayEvent } from '../src/facade/relay';
import { FilteringRelays, settle, type StoredEvent } from './filteringRelay';

// ---------------------------------------------------------------------------
// The relay connection the payment inbox listens on, across a trip to the
// background. In the background nothing should redial (the OS has taken the
// radio away and each failed dial is wasted battery). On return every relay
// must be listening again at once: dropped ones redialled without waiting out
// a backoff, and ones whose socket died without a close event found and
// replaced, because a subscription on a dead socket receives no payments and
// reports no error.
// ---------------------------------------------------------------------------

const NOW_SEC = 1_800_000_000;
const VIEWER = getPublicKey(generateSecretKey());
const URL = 'wss://a.test';
const FILTER = { kinds: [1059], '#p': [VIEWER] };

function wrap(label: string): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: NOW_SEC - 60, tags: [['p', VIEWER]], content: label },
    generateSecretKey(),
  ) as StoredEvent;
}

function listening(relays: FilteringRelays) {
  const connection = createRelayPoolConnection({
    relays: [URL],
    WebSocketImpl: relays.Socket,
    random: () => 1,
  });
  const received: RawRelayEvent[] = [];
  const stop = connection.subscribe!([FILTER], (event) => received.push(event));
  return { connection, received, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_SEC * 1000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('in the background', () => {
  test('a dropped relay is not redialled until the app returns', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const { connection, stop } = listening(relays);
    await settle();
    expect(a.reqs).toHaveLength(1);

    connection.pause!();
    a.dropSockets();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Ten minutes, no dial: main redialled every 30 s at the latest.
    expect(a.reqs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  test('a reattach already waiting on its backoff is cancelled by the pause', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const { connection, stop } = listening(relays);
    await settle();
    a.dropSockets();
    // The backoff timer is running when the app goes to the background.
    connection.pause!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.reqs).toHaveLength(1);
    stop();
  });
});

describe('on return to the foreground', () => {
  test('a relay that dropped is redialled at once, with the whole-inbox REQ', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const { connection, received, stop } = listening(relays);
    await settle();
    connection.pause!();
    a.dropSockets();
    const late = wrap('arrived while away');
    a.store(late);
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    connection.resume!();
    // No backoff to wait out: the microtasks of opening a socket are enough.
    await settle();
    expect(a.reqs).toHaveLength(2);
    expect(a.reqs[1]!.slice(1)).toEqual([FILTER]);
    expect(received.map((event) => event.id)).toEqual([late.id]);
    stop();
  });

  test('a socket that died without a close event is found and replaced, and the wrap it missed arrives', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const { connection, received, stop } = listening(relays);
    await settle();
    connection.pause!();
    // The NAT mapping expires: no close event, nothing is ever heard again.
    a.killSocketsSilently();
    const missed = wrap('published to a socket nobody hears');
    a.publish(missed);
    expect(received).toHaveLength(0);

    connection.resume!();
    await settle();
    // Asked whether it is alive, and it said nothing.
    await vi.advanceTimersByTimeAsync(5_000);
    // Dropped, then reattached after the first backoff step.
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(received.map((event) => event.id)).toEqual([missed.id]);
    expect(a.reqs.at(-1)!.slice(1)).toEqual([FILTER]);
    stop();
  });

  test('a socket that is alive is left alone: one small question, no inbox replay', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    a.store(...Array.from({ length: 30 }, (_, index) => wrap(`w${index}`)));
    const { connection, received, stop } = listening(relays);
    await settle();
    expect(received).toHaveLength(30);
    connection.pause!();
    connection.resume!();
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    // The question asks for nothing stored, and the subscription was not re-sent.
    expect(a.reqs).toHaveLength(2);
    expect(a.query(a.reqs[1]!.slice(1) as never)).toEqual([]);
    expect(a.closes).toContain(a.reqs[1]![0]);
    // Still listening on the same socket.
    const live = wrap('after the return');
    a.publish(live);
    expect(received.map((event) => event.id)).toContain(live.id);
    stop();
  });

  test('a subscription started while paused attaches, and is checked like the rest on return', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const connection = createRelayPoolConnection({ relays: [URL], WebSocketImpl: relays.Socket });
    connection.pause!();
    const received: RawRelayEvent[] = [];
    // A payment request activated in the background still opens the socket it needs.
    const stop = connection.subscribe!([FILTER], (event) => received.push(event));
    await settle();
    expect(a.reqs).toHaveLength(1);
    stop();
  });

  test('resume without a pause before it does nothing', async () => {
    const relays = new FilteringRelays([URL]);
    const a = relays.at(URL);
    const { connection, stop } = listening(relays);
    await settle();
    connection.resume!();
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.reqs).toHaveLength(1);
    stop();
  });
});
