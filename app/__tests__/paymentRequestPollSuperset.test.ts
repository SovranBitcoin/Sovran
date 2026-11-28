/**
 * @jest-environment node
 *
 * The payment-request poll keeps a `since` window (it runs every 15 s; the
 * whole inbox each time would be the heat the window exists to avoid). `main`
 * had one too. This is the proof that the window was only ever WIDENED:
 *
 *   every poll here asks each relay for at least what `main`'s poll at the
 *   same moment would have asked that relay for.
 *
 * `main`'s poll: no bound on the first poll, then `since = newest − 48 h` on
 * every relay, where `newest` is the largest `created_at` it had seen. Here:
 * `since = min(newest, now) − 72 h`, and only on a relay that has itself been
 * read to its end without a bound; no bound on any other relay, on the first
 * poll after a return to the foreground, or every six hours. `min(newest,
 * now) ≤ newest` and `72 h > 48 h`, so each relay's lower bound here is at or
 * below `main`'s, or absent. The relays below ENFORCE `since`, so the claim is
 * checked on what they actually return, poll by poll, over a generated
 * history that includes backdated, late-published and future-dated wraps and
 * a relay that is offline for a while.
 */
import type { AppStateStatus } from 'react-native';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { FilteringRelays, type StoredEvent } from '../../nostr/__tests__/filteringRelay';

// The persisted relay-list store is not under test: no relays beyond the defaults.
jest.mock('@/shared/lib/nostr/outbox/relayListStore', () => ({ getOwnWriteRelays: () => [] }));

import { createPaymentRequestNostrTransportPlugin } from '@/shared/lib/cashu/paymentRequestNostrTransport';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import { getPaymentInbox } from '@/shared/lib/nostr/paymentInbox';

jest.mock('@/shared/lib/nostr/giftWrapCache', () => ({
  giftWrapCache: {
    unwrap: () => ({
      content: '{"id":"r","unit":"sat","mint":"https://mint.example","proofs":[]}',
      senderPubkey: 'c'.repeat(64),
    }),
    cache: { hydrate: async () => undefined },
  },
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  quiet.child = () => quiet;
  return { log: quiet, cashuLog: quiet, monotonicNow: () => Date.now() };
});

const START_SEC = 1_800_000_000;
const HOUR = 60 * 60;
const POLL_INTERVAL_MS = 15_000;
const signerKey = new Uint8Array(32).fill(1);
const VIEWER = getPublicKey(signerKey);
const relays = new FilteringRelays();
const MAIN_FILTER = { kinds: [4, 1059], '#p': [VIEWER] };

/** Deterministic 0..1, so a failure reproduces. */
function prng(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

function wrap(createdAt: number): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: createdAt, tags: [['p', VIEWER]], content: `c-${createdAt}` },
    generateSecretKey()
  ) as StoredEvent;
}

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = relays.Socket;
});
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: START_SEC * 1000 });
});
afterEach(async () => {
  await jest.advanceTimersByTimeAsync(60_000);
  jest.useRealTimers();
});

it('each poll returns, relay by relay, everything main’s poll would have returned', async () => {
  const random = prng(20261128);
  const nowSec = () => Math.floor(Date.now() / 1000);
  /** Per poll: the ids this build was handed. */
  const polls: Set<string>[] = [];
  let state: AppStateStatus = 'active';
  const listeners = new Set<(next: AppStateStatus) => void>();
  const inbox = getPaymentInbox()!;
  const plugin = createPaymentRequestNostrTransportPlugin({
    getSignerKey: () => signerKey,
    appState: {
      get currentState() {
        return state;
      },
      addEventListener: (_type, listener) => {
        listeners.add(listener);
        return { remove: () => listeners.delete(listener) };
      },
    },
    // Polls only: the live subscription would deliver everything by itself
    // and hide what the window does.
    loadDataLayer: async () => ({
      subscribeDmEnvelopes: () => () => undefined,
      getDmEnvelopes: async (request) => {
        const got = new Set<string>();
        polls.push(got);
        const result = await inbox.getDmEnvelopes({
          ...request,
          onLateEnvelopes: (late, relay) => {
            for (const envelope of late) got.add(envelope.id);
            request.onLateEnvelopes?.(late, relay);
          },
        });
        result.map((resolved) => resolved.envelopes.forEach((envelope) => got.add(envelope.id)));
        return result;
      },
    }),
  });
  let handler: { activate(op: unknown): void } | undefined;
  const context: unknown = {
    services: {
      paymentRequestReceiveService: {
        ingestPayload: async () => ({ attempt: { state: 'finalized' } }),
        recoverPendingAttempts: async () => undefined,
        registerTransportHandler: (value: typeof handler) => {
          handler = value;
          return () => undefined;
        },
      },
    },
  };
  const dispose = await plugin.onInit?.(context as never);

  // `main`'s side of the comparison, kept per poll from what its own filters
  // would have returned.
  let mainNewest: number | undefined;
  const mainPoll = (): Set<string> => {
    const filter =
      mainNewest === undefined ? MAIN_FILTER : { ...MAIN_FILTER, since: mainNewest - 48 * HOUR };
    const got = new Set<string>();
    for (const url of DEFAULT_RELAYS) {
      const relay = relays.at(url);
      if (relay.offline) continue;
      for (const event of relay.query([filter])) {
        got.add(event.id);
        mainNewest = Math.max(mainNewest ?? event.created_at, event.created_at);
      }
    }
    return got;
  };

  for (const url of DEFAULT_RELAYS) relays.at(url).store(wrap(START_SEC - 10));
  const flaky = relays.at(DEFAULT_RELAYS[2]!);
  const mainPolls: Set<string>[] = [];
  const onePoll = async () => {
    // What arrives before this poll: dated anywhere from four days back to a
    // little ahead, on one relay or on all of them.
    for (let n = Math.floor(random() * 3); n > 0; n -= 1) {
      const event = wrap(nowSec() - Math.floor((random() * 100 - 4) * HOUR));
      const everywhere = random() < 0.5;
      for (const url of DEFAULT_RELAYS) {
        if (everywhere || random() < 0.3) relays.at(url).store(event);
      }
    }
    mainPolls.push(mainPoll());
    await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  };

  mainPolls.push(mainPoll());
  handler!.activate({ id: 'request' });
  await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1);
  for (let tick = 1; tick < 60; tick += 1) {
    if (tick === 15) {
      flaky.offline = true;
      flaky.dropSockets();
    }
    if (tick === 35) flaky.offline = false;
    await onePoll();
  }
  await jest.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

  expect(polls.length).toBeGreaterThanOrEqual(mainPolls.length);
  mainPolls.forEach((main, index) => {
    const missing = [...main].filter((id) => !polls[index]!.has(id));
    expect({ poll: index, missing }).toEqual({ poll: index, missing: [] });
  });
  // The comparison had something to compare: windowed polls did happen.
  const asked = relays.all().flatMap((relay) => relay.filtersAsked());
  expect(asked.some((filter) => typeof filter.since === 'number')).toBe(true);
  if (typeof dispose === 'function') await dispose();
});
