import { afterEach, describe, expect, test, vi } from 'vitest';
import { NostrClient } from '../src/client';
import { createBatcher } from '../src/facade/batcher';
import { createPendingSet } from '../src/facade/cache/pending';
import { createRelayPoolConnection } from '../src/facade/relay';
import { createRelaySocketPool } from '../src/facade/relay/socket-pool';
import { answered, resolveAcrossTiers, resolveAllTiers, type TierCandidate } from '../src/tiers';

// ---------------------------------------------------------------------------
// One callback that throws must not leave a read unsettled, a key loading, a
// subscription unaware its socket closed, or a relay without a reconnect.
// ---------------------------------------------------------------------------

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** Today's code lets the throw out to the caller; the assertions after it say what was skipped. */
function swallow(run: () => void): void {
  try {
    run();
  } catch {
    // asserted below
  }
}

/** Settles within a few macrotasks, or reports that it did not. */
async function settlesSoon<T>(promise: Promise<T>): Promise<{ settled: true; value: T } | { settled: false }> {
  const timeout = new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 20));
  return Promise.race([promise.then((value) => ({ settled: true as const, value })), timeout]);
}

describe('aggregate read', () => {
  test('a merge that throws for the only tier still settles the read, as a failed tier', async () => {
    const candidates: TierCandidate<string[]>[] = [{ tier: 'relay', attempt: async () => answered(['a']) }];
    const read = resolveAllTiers<string[]>(candidates, {
      count: (value) => value.length,
      merge: () => {
        throw new Error('ingest failed');
      },
    });
    const outcome = await settlesSoon(read);
    expect(outcome.settled).toBe(true);
    if (!outcome.settled) return;
    expect(outcome.value.isErr()).toBe(true);
    expect(outcome.value._unsafeUnwrapErr().attempts).toEqual([
      expect.objectContaining({ tier: 'relay', outcome: 'failed' }),
    ]);
  });

  test('an onUpdate that throws does not stop the final tick', async () => {
    let releaseRelay!: () => void;
    const candidates: TierCandidate<string[]>[] = [
      { tier: 'nagg', attempt: async () => answered(['a']) },
      { tier: 'primal', attempt: () => new Promise((resolve) => setTimeout(() => resolve(answered(['b'])), 1)) },
      {
        tier: 'relay',
        attempt: () => new Promise((resolve) => (releaseRelay = () => resolve(answered(['c'])))),
      },
    ];
    const ticks: boolean[] = [];
    const first = await resolveAllTiers<string[]>(candidates, {
      gate: { minItems: 1 },
      count: (value) => value.length,
      merge: (acc, next) => [...(acc ?? []), ...next],
      onUpdate: (envelope) => {
        ticks.push(envelope.complete);
        if (!envelope.complete) throw new Error('listener broke');
      },
    });
    expect(first.isOk()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    releaseRelay();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ticks).toEqual([false, true]);
  });
});

describe('sequential read', () => {
  test('a tier whose attempt throws falls through to the next tier', async () => {
    const candidates: TierCandidate<string>[] = [
      {
        tier: 'primal',
        attempt: () => {
          throw new Error('adapter blew up');
        },
      },
      { tier: 'relay', attempt: async () => answered('from relay') },
    ];
    const result = await resolveAcrossTiers(candidates);
    expect(result._unsafeUnwrap()).toEqual({ tier: 'relay', value: 'from relay' });
  });
});

describe('pending set', () => {
  test('a listener that throws on one key does not strand the next key loading', () => {
    const pending = createPendingSet();
    pending.begin(['a', 'b']);
    pending.subscribeKey('a', () => {
      throw new Error('row broke');
    });
    const onB = vi.fn();
    pending.subscribeKey('b', onB);
    swallow(() => pending.end(['a', 'b']));
    expect(pending.has('a')).toBe(false);
    expect(pending.has('b')).toBe(false);
    expect(onB).toHaveBeenCalledTimes(1);
  });
});

describe('batcher', () => {
  test('a fetch that throws rejects its keys and lets them be asked again', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const batcher = createBatcher<string>({
      fetch: () => {
        calls += 1;
        if (calls === 1) throw new Error('fetch broke');
        return (key: string) => Promise.resolve(`${key}!`);
      },
    });
    const first = batcher.load('a');
    const rejected = expect(first).rejects.toThrow('fetch broke');
    await vi.advanceTimersByTimeAsync(16);
    await rejected;
    expect(batcher.has('a')).toBe(false);
    const second = batcher.load('a');
    await vi.advanceTimersByTimeAsync(16);
    expect(await second).toBe('a!');
  });

  test('a resolver that throws for one key rejects that key and still answers the rest', async () => {
    vi.useFakeTimers();
    const batcher = createBatcher<string>({
      fetch: () => (key: string) => {
        if (key === 'a') throw new Error('resolver broke');
        return Promise.resolve(`${key}!`);
      },
    });
    const a = batcher.load('a');
    const b = batcher.load('b');
    const rejected = expect(a).rejects.toThrow('resolver broke');
    // Today's code lets the throw out of the timer; the assertions say what it skipped.
    await vi.advanceTimersByTimeAsync(16).catch(() => undefined);
    expect(batcher.has('a')).toBe(false);
    await rejected;
    expect(await b).toBe('b!');
    expect(batcher.has('b')).toBe(false);
  });
});

class ScriptedSocket {
  static instances: ScriptedSocket[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: unknown[][] = [];
  constructor(public url: string) {
    ScriptedSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.({}));
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as unknown[]);
  }
  close() {}
}
const Scripted = ScriptedSocket as unknown as new (url: string) => never;

describe('relay socket pool', () => {
  test('every subscription on a dropped socket hears onClosed, even after one throws', async () => {
    ScriptedSocket.instances = [];
    const pool = createRelaySocketPool({ WebSocketImpl: Scripted, idleCloseMs: 1_000, maxSubscriptionsPerSocket: 8 });
    const second = vi.fn();
    pool.subscribe('wss://r', 'one', [], {
      onFrame() {},
      onClosed() {
        throw new Error('handler broke');
      },
    });
    pool.subscribe('wss://r', 'two', [], { onFrame() {}, onClosed: second });
    expect(ScriptedSocket.instances).toHaveLength(1);
    swallow(() => ScriptedSocket.instances[0]!.onclose?.({}));
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('relay one-shot read', () => {
  test('a relay listed twice is asked once, so the read settles on its EOSE', async () => {
    vi.useFakeTimers();
    class AnsweringSocket extends ScriptedSocket {
      override send(raw: string) {
        super.send(raw);
        const [type, subId] = JSON.parse(raw) as [string, string];
        // Only r1 answers; r2 stays silent.
        if (type === 'REQ' && this.url === 'wss://r1') {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) }));
        }
      }
    }
    ScriptedSocket.instances = [];
    const connection = createRelayPoolConnection({
      relays: ['wss://r1', 'wss://r1', 'wss://r2'],
      WebSocketImpl: AnsweringSocket as unknown as new (url: string) => never,
      settleMs: 5,
    });
    const read = connection.request([{ kinds: [1] }], { timeoutMs: 10_000 });
    let done = false;
    void read.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
    expect((await read).isOk()).toBe(true);
    const r1Reqs = ScriptedSocket.instances
      .filter((socket) => socket.url === 'wss://r1')
      .flatMap((socket) => socket.sent.filter((frame) => frame[0] === 'REQ'));
    expect(r1Reqs).toHaveLength(1);
  });
});

describe('NostrClient', () => {
  test('a subscriber whose onError throws does not stop the relay reconnecting', async () => {
    vi.useFakeTimers();
    ScriptedSocket.instances = [];
    const client = new NostrClient({ relays: ['wss://live.test'], WebSocketImpl: Scripted, random: () => 1 });
    await vi.advanceTimersByTimeAsync(0);
    client.subscribeRelay('wss://live.test', [{ kinds: [1] }], {
      onEvent() {},
      onEose() {},
      onError() {
        throw new Error('subscriber broke');
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    const dialsBefore = ScriptedSocket.instances.length;
    swallow(() => ScriptedSocket.instances.at(-1)!.onclose?.({}));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ScriptedSocket.instances.length).toBeGreaterThan(dialsBefore);
    client.dispose();
  });
});
