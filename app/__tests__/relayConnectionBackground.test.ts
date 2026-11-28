/**
 * @jest-environment node
 *
 * The app paused the account's `NostrClient` in the background, but the
 * payment inbox listens on a different pool: the facade's shared relay
 * connection, with reconnect timers of its own. It kept redialling in the
 * background, and nothing made it listen again on return.
 *
 * The real shared connection and payment inbox run here against relays that
 * enforce filters; `AppState` is the input.
 */
import { AppState, type AppStateStatus } from 'react-native';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { FilteringRelays, type StoredEvent } from '../../nostr/__tests__/filteringRelay';

import { subscribeDmEnvelopesLive } from '@/features/payments/data/dmEnvelopeClient';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';

jest.mock('@/shared/lib/logger', () => {
  const quiet: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  quiet.child = () => quiet;
  return { log: quiet, nostrLog: quiet, paymentLog: quiet };
});
jest.mock('@/shared/lib/nostr/outbox/relayListStore', () => ({ getOwnWriteRelays: () => [] }));

const NOW_SEC = 1_800_000_000;
const VIEWER = getPublicKey(generateSecretKey());
const relays = new FilteringRelays();
let appState: ((state: AppStateStatus) => void) | undefined;

function wrap(label: string): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: NOW_SEC - 60, tags: [['p', VIEWER]], content: label },
    generateSecretKey()
  ) as StoredEvent;
}

/** REQs for the viewer's wraps a relay has been sent (not the relay-list lookup, not a probe). */
const inboxReqs = (url: string) =>
  relays
    .at(url)
    .filtersAsked()
    .filter((filter) => filter.kinds?.includes(1059) && !filter.ids).length;

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = relays.Socket;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appState = listener as typeof appState;
    return { remove: jest.fn() };
  });
});
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: NOW_SEC * 1000 });
  // The connection is shared and outlives a test; what the relays hold and
  // were asked does not.
  for (const relay of relays.all()) {
    relay.stored.length = 0;
    relay.reqs.length = 0;
  }
});
afterEach(async () => {
  // Let idle sockets close, so the next test opens its own.
  await jest.advanceTimersByTimeAsync(60_000);
  jest.useRealTimers();
});

it('stops redialling in the background, and has every relay listening again on return', async () => {
  const received: string[] = [];
  const stop = subscribeDmEnvelopesLive(VIEWER, (page) =>
    received.push(...page.envelopes.map((envelope) => envelope.id))
  );
  await jest.advanceTimersByTimeAsync(100);
  for (const url of DEFAULT_RELAYS) expect(inboxReqs(url)).toBe(1);

  appState?.('background');
  for (const url of DEFAULT_RELAYS) relays.at(url).dropSockets();
  await jest.advanceTimersByTimeAsync(30 * 60_000);
  // Half an hour in the background: not one redial.
  for (const url of DEFAULT_RELAYS) expect(inboxReqs(url)).toBe(1);

  const paid = wrap('paid while away');
  relays.at(DEFAULT_RELAYS[3]!).store(paid);
  appState?.('active');
  // At once: no backoff is waited out.
  await jest.advanceTimersByTimeAsync(50);
  for (const url of DEFAULT_RELAYS) expect(inboxReqs(url)).toBe(2);
  expect(received).toEqual([paid.id]);
  stop();
});

it('finds a relay whose socket died without a close event, and the payment it was not hearing', async () => {
  const received: string[] = [];
  const stop = subscribeDmEnvelopesLive(VIEWER, (page) =>
    received.push(...page.envelopes.map((envelope) => envelope.id))
  );
  await jest.advanceTimersByTimeAsync(100);
  const silent = relays.at(DEFAULT_RELAYS[1]!);
  appState?.('background');
  silent.killSocketsSilently();
  const paid = wrap('published to a dead socket');
  silent.publish(paid);
  appState?.('active');
  await jest.advanceTimersByTimeAsync(100);
  expect(received).toEqual([]);
  // The relay was asked, said nothing for five seconds, and was redialled.
  await jest.advanceTimersByTimeAsync(7_000);
  expect(received).toEqual([paid.id]);
  stop();
});

it('`inactive` (the app switcher, a system sheet) pauses nothing', async () => {
  const stop = subscribeDmEnvelopesLive(VIEWER, () => {});
  await jest.advanceTimersByTimeAsync(100);
  const url = DEFAULT_RELAYS[0]!;
  const before = inboxReqs(url);
  appState?.('inactive');
  relays.at(url).dropSockets();
  await jest.advanceTimersByTimeAsync(5_000);
  expect(inboxReqs(url)).toBe(before + 1);
  stop();
});
