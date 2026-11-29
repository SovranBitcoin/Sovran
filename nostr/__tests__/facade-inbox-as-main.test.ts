import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { DmEnvelope, DmEnvelopesBundle, DmEnvelopesRequest } from '../src/facade';
import { createRelayPoolConnection, createRelayTier } from '../src/facade/relay';
import type { TierOutcome } from '../src/tiers';
import { FilteringRelays, settle, type StoredEvent } from './filteringRelay';
import { createMainDmTier, createMainRelayPoolConnection } from './mainIntake';

// ---------------------------------------------------------------------------
// The payment inbox on this branch must behave as it does on `main`.
//
// Ecash sent as a message and NUT-18 replies arrive as gift wraps through the
// relay tier's two DM methods. Their files are shared with profile reads,
// which this branch changes, so "no diff against main" cannot be shown by
// `git diff` alone. Instead every scenario below is run twice against relays
// that enforce filters as real ones do: once through `main`'s code
// (`mainIntake.ts`, a frozen copy) and once through the branch's. The two
// runs must agree on every REQ (subscription id and filters), every CLOSE,
// how many sockets are open at each moment, and every envelope delivered, in
// order.
//
// The relays here are honest. What the branch does differently with a frame a
// relay had no business sending (wrong kind, wrong recipient, bad id, bad
// signature, outside `since`) is in `facade-relay-dedupe-poison.test.ts`.
// ---------------------------------------------------------------------------

const NOW_SEC = 1_800_000_000;
const DAY = 24 * 60 * 60;
const viewerKey = generateSecretKey();
const VIEWER = getPublicKey(viewerKey);
const STRANGER = getPublicKey(generateSecretKey());

const A = 'wss://a.test';
const B = 'wss://b.test';
const SLOW = 'wss://slow.test';
const OFFLINE = 'wss://offline.test';
const CAPPED = 'wss://capped.test';
/** A relay whose socket cannot even be constructed (a URL the platform refuses). */
const REFUSED = 'wss://refused.test';
const RELAYS = [A, B, SLOW, OFFLINE, CAPPED, REFUSED];

function event(kind: number, createdAt: number, to: string, label: string): StoredEvent {
  return JSON.parse(
    JSON.stringify(
      finalizeEvent({ kind, created_at: createdAt, tags: [['p', to]], content: label }, generateSecretKey()),
    ),
  ) as StoredEvent;
}

// One set of events for both runs: the ids must be the same to compare.
const wraps = Array.from({ length: 8 }, (_, i) => event(1059, NOW_SEC - i * (DAY / 2) - 60, VIEWER, `wrap-${i}`));
const legacy = [event(4, NOW_SEC - 300, VIEWER, 'legacy-0'), event(4, NOW_SEC - 5 * DAY, VIEWER, 'legacy-1')];
const notMine = [event(1059, NOW_SEC - 90, STRANGER, 'someone-else'), event(1, NOW_SEC - 90, VIEWER, 'a note')];
const liveA = event(1059, NOW_SEC - 2 * DAY + 5, VIEWER, 'live-a');
const liveLegacy = event(4, NOW_SEC + 2, VIEWER, 'live-legacy');
const whileDown = event(1059, NOW_SEC - DAY, VIEWER, 'stored-while-down');
const afterReturn = event(1059, NOW_SEC - 40, VIEWER, 'after-return');

type DmTier = {
  getDmEnvelopes(request: DmEnvelopesRequest): Promise<TierOutcome<DmEnvelopesBundle>>;
  dmLiveSubscribe(request: DmEnvelopesRequest, onEnvelope: (envelope: DmEnvelope) => void): () => void;
};

type SocketCtor = new (url: string) => never;

const IMPLEMENTATIONS: Record<'main' | 'branch', (Socket: SocketCtor, urls: string[]) => DmTier> = {
  main: (Socket, urls) =>
    createMainDmTier({
      connection: createMainRelayPoolConnection({ relays: urls, WebSocketImpl: Socket }),
    }),
  branch: (Socket, urls) => {
    const tier = createRelayTier({
      connection: createRelayPoolConnection({ relays: urls, WebSocketImpl: Socket }),
    });
    return {
      getDmEnvelopes: (request) => tier.getDmEnvelopes!(request),
      dmLiveSubscribe: (request, onEnvelope) => tier.dmLiveSubscribe!(request, onEnvelope),
    };
  },
};

function world() {
  const relays = new FilteringRelays(RELAYS);
  relays.at(A).store(...wraps.slice(0, 5), legacy[0]!, ...notMine);
  relays.at(B).store(...wraps.slice(3), legacy[1]!, notMine[0]!);
  relays.at(SLOW).store(...wraps, ...legacy);
  relays.at(SLOW).slowMs = 400;
  relays.at(OFFLINE).offline = true;
  relays.at(CAPPED).store(...wraps, ...legacy);
  relays.at(CAPPED).defaultLimit = 3;
  return relays;
}

/** Every socket a run opened, with when: a relay that is down is still dialled, and when is main's to decide. */
let dials: [atMs: number, url: string][] = [];

function recordingDials(relays: FilteringRelays): SocketCtor {
  const Base = relays.Socket as unknown as new (url: string) => object;
  return class extends Base {
    constructor(url: string) {
      dials.push([Date.now() - NOW_SEC * 1000, url]);
      if (url === REFUSED) throw new Error('refused');
      super(url);
    }
  } as unknown as SocketCtor;
}

/** Everything observable about a run so far. */
function snapshot(relays: FilteringRelays, extra: Record<string, unknown>) {
  return {
    atMs: Date.now() - NOW_SEC * 1000,
    dials: [...dials],
    relays: Object.fromEntries(
      relays.all().map((relay) => [
        relay.url,
        { reqs: JSON.parse(JSON.stringify(relay.reqs)), closes: [...relay.closes], sockets: relay.sockets.size },
      ]),
    ),
    ...extra,
  };
}

const outcomeOf = (outcome: TierOutcome<DmEnvelopesBundle>) =>
  outcome.kind === 'answered'
    ? { kind: outcome.kind, envelopes: outcome.value.envelopes, cursor: outcome.value.cursor }
    : outcome.kind === 'failed'
      ? { kind: outcome.kind, error: { type: outcome.error.type, message: outcome.error.message } }
      : { kind: outcome.kind };

type Scenario = (tier: DmTier, relays: FilteringRelays) => Promise<unknown[]>;

async function runBoth(scenario: Scenario, urls = RELAYS) {
  const traces: Record<string, unknown[]> = {};
  for (const name of ['main', 'branch'] as const) {
    vi.setSystemTime(NOW_SEC * 1000);
    const relays = world();
    dials = [];
    traces[name] = await scenario(IMPLEMENTATIONS[name](recordingDials(relays), urls), relays);
    vi.clearAllTimers();
  }
  return traces as { main: unknown[]; branch: unknown[] };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('inbox reads: the same REQs and the same envelopes as main', () => {
  test('the whole inbox, from relays that overlap, lag, cap their answer or are down', async () => {
    const { main, branch } = await runBoth(async (tier, relays) => {
      const reading = tier.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 3_000 });
      const trace: unknown[] = [];
      for (const stepMs of [0, 49, 1, 350, 2_600, 6_000]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        trace.push(snapshot(relays, {}));
      }
      trace.push(outcomeOf(await reading));
      return trace;
    });
    expect(branch).toEqual(main);
    // Not vacuous: the read returned the viewer's envelopes and nobody else's.
    const answer = main.at(-1) as { kind: string; envelopes: DmEnvelope[] };
    expect(answer.kind).toBe('answered');
    const ids = answer.envelopes.map((envelope) => envelope.id);
    expect(ids).toEqual(expect.arrayContaining([...wraps.slice(0, 5), legacy[0]!, legacy[1]!].map((e) => e.id)));
    expect(ids).not.toContain(notMine[0]!.id);
    expect(ids).not.toContain(notMine[1]!.id);
  });

  test('a poll with `since`: the same bounded filter, the same envelopes', async () => {
    const since = NOW_SEC - 2 * DAY;
    const { main, branch } = await runBoth(async (tier, relays) => {
      const reading = tier.getDmEnvelopes({ viewerPubkey: VIEWER, since, timeoutMs: 6_000 });
      await vi.advanceTimersByTimeAsync(500);
      return [snapshot(relays, {}), outcomeOf(await reading)];
    });
    expect(branch).toEqual(main);
    const asked = (main[0] as ReturnType<typeof snapshot>).relays[A]!.reqs[0] as unknown[];
    expect(asked.slice(1)).toEqual([{ kinds: [4, 1059], '#p': [VIEWER], since }]);
    const answer = main[1] as { envelopes: DmEnvelope[] };
    expect(answer.envelopes.length).toBeGreaterThan(0);
    expect(answer.envelopes.every((envelope) => envelope.createdAtSec >= since)).toBe(true);
  });

  test('no relay answers: the same failure, at the same moment', async () => {
    const { main, branch } = await runBoth(
      async (tier, relays) => {
        relays.at(A).silent = true;
        const reading = tier.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 1_000 });
        const trace: unknown[] = [];
        for (const stepMs of [999, 2, 6_000]) {
          await vi.advanceTimersByTimeAsync(stepMs);
          trace.push(snapshot(relays, {}));
        }
        trace.push(outcomeOf(await reading));
        // The next read dials again.
        relays.at(A).silent = false;
        const again = tier.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 1_000 });
        await vi.advanceTimersByTimeAsync(100);
        trace.push(snapshot(relays, {}), outcomeOf(await again));
        return trace;
      },
      [A, OFFLINE],
    );
    expect(branch).toEqual(main);
    expect(main.at(-3)).toEqual({ kind: 'failed', error: { type: 'network', message: 'all relays failed' } });
    expect((main.at(-1) as { kind: string }).kind).toBe('answered');
  });

  test('a read the caller aborts ends the same way', async () => {
    const { main, branch } = await runBoth(async (tier, relays) => {
      const controller = new AbortController();
      const reading = tier.getDmEnvelopes({ viewerPubkey: VIEWER, timeoutMs: 3_000, signal: controller.signal });
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await vi.advanceTimersByTimeAsync(10);
      return [snapshot(relays, {}), outcomeOf(await reading)];
    });
    expect(branch).toEqual(main);
  });
});

describe('the live inbox: the same subscription, redials and deliveries as main', () => {
  test('first attach, live arrivals, duplicates, two drops with their backoff, and the stop', async () => {
    const { main, branch } = await runBoth(async (tier, relays) => {
      const delivered: DmEnvelope[] = [];
      const trace: unknown[] = [];
      const mark = () => trace.push(snapshot(relays, { delivered: [...delivered] }));
      const stop = tier.dmLiveSubscribe({ viewerPubkey: VIEWER }, (envelope) => delivered.push(envelope));
      await settle();
      mark();
      await vi.advanceTimersByTimeAsync(500);
      mark();

      // A wrap arrives on one relay, then the same wrap on another.
      relays.at(A).publish(liveA);
      relays.at(B).publish(liveA);
      // Things the subscription did not ask for reach nobody.
      relays.at(A).publish(event(1059, NOW_SEC, STRANGER, 'not-mine'));
      relays.at(B).publish(liveLegacy);
      mark();

      // A relay drops. One wrap is stored there while the socket is down.
      relays.at(A).dropSockets();
      relays.at(A).store(whileDown);
      for (const stepMs of [0, 999, 1, 50]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        mark();
      }

      // It drops again straight after returning, and again once more.
      relays.at(A).dropSockets();
      for (const stepMs of [999, 1, 50]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        mark();
      }
      relays.at(A).dropSockets();
      relays.at(B).dropSockets();
      for (const stepMs of [999, 1, 999, 1, 2_000, 50]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        mark();
      }
      relays.at(A).publish(afterReturn);
      mark();

      // A relay that never comes up is redialled on main's schedule.
      for (const stepMs of [10_000, 30_000, 60_000, 60_000]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        mark();
      }

      stop();
      mark();
      relays.at(A).publish(event(1059, NOW_SEC, VIEWER, 'after-stop'));
      await vi.advanceTimersByTimeAsync(10_000);
      mark();
      return trace;
    });
    expect(branch).toEqual(main);

    // Not vacuous: main delivered each envelope once, the one stored during
    // the outage included, and asked every relay for the unbounded inbox.
    const last = main.at(-1) as ReturnType<typeof snapshot> & { delivered: DmEnvelope[] };
    const ids = last.delivered.map((envelope) => envelope.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining([liveA.id, liveLegacy.id, whileDown.id, afterReturn.id]));
    for (const req of last.relays[A]!.reqs as unknown[][]) {
      expect(req.slice(1)).toEqual([{ kinds: [4, 1059], '#p': [VIEWER] }]);
    }
    expect(last.relays[A]!.reqs.length).toBeGreaterThan(3);
    expect(last.relays[OFFLINE]!.reqs).toEqual([]);
    // The relay that is down was dialled at 0 s, then after 1, 2, 4, 8, 16 and
    // from there every 30 s, until the stop.
    for (const down of [OFFLINE, REFUSED]) {
      const dialled = last.dials.filter(([, url]) => url === down).map(([atMs]) => atMs);
      expect(dialled.slice(0, 8)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 61_000, 91_000]);
    }
  });
});
