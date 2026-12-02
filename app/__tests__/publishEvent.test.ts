/**
 * Unit tests for the central publish seam, over a fake `NostrClient` whose
 * relays accept or refuse each publish as the test says.
 */
/* eslint-disable import/first */

jest.mock('@/shared/lib/logger', () => ({
  nostrLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { RelayRefusedError, type NostrClient, type UnsignedNostrEvent } from 'nostr/client';
import type { VerifiedEvent } from 'nostr-tools/pure';

import { accountHolders } from '@/shared/lib/account/accountRegistry';
import { publishEvent } from '@/shared/lib/nostr/publish';
import { asVerified } from './helpers/fakeNostrClient';

type FakeRelay = { url: string; publish: jest.Mock };

function relay(url: string, impl: () => Promise<boolean>): FakeRelay {
  return { url, publish: jest.fn(impl) };
}

/** A client whose pool is `relays`; a url names a relay with or without its trailing slash. */
function fakeClient(relays: FakeRelay[], signer: unknown = {}): NostrClient {
  const find = (url: string) => relays.find((r) => r.url === url.replace(/\/$/, ''));
  return {
    signer,
    relayUrls: () => relays.map((r) => r.url),
    signEvent: (template: UnsignedNostrEvent) =>
      (signer as { sign: (t: UnsignedNostrEvent) => VerifiedEvent }).sign(template),
    publishToRelay: async (url: string) => {
      const target = find(url);
      if (!target) throw new Error(`not in pool: ${url}`);
      await target.publish();
    },
  } as unknown as NostrClient;
}

function signedEvent(id = 'evt1'): VerifiedEvent {
  return asVerified({
    id,
    kind: 7,
    sig: 'sig',
    pubkey: 'p',
    created_at: 1,
    tags: [],
    content: '',
  });
}

const accept = () => Promise.resolve(true);
const reject =
  (msg = 'boom') =>
  () =>
    Promise.reject(new Error(msg));

const fastRetry = { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 };

describe('publishEvent', () => {
  it('returns ok with all relays accepted', async () => {
    const client = fakeClient([relay('wss://a', accept), relay('wss://b', accept)]);
    const res = await publishEvent({ client, event: signedEvent(), retry: fastRetry });

    expect(res.isOk()).toBe(true);
    const value = res._unsafeUnwrap();
    expect(value.anyAccepted).toBe(true);
    expect(value.accepted).toHaveLength(2);
    expect(value.failed).toHaveLength(0);
    expect(value.eventId).toBe('evt1');
  });

  it('retries only the failed relay, then succeeds', async () => {
    let bCalls = 0;
    const b = relay('wss://b', () => {
      bCalls += 1;
      return bCalls >= 2 ? Promise.resolve(true) : Promise.reject(new Error('temp'));
    });
    const a = relay('wss://a', accept);
    const client = fakeClient([a, b]);

    const res = await publishEvent({ client, event: signedEvent(), retry: fastRetry });

    expect(res.isOk()).toBe(true);
    expect(a.publish).toHaveBeenCalledTimes(1); // accepted first round, never retried
    expect(b.publish).toHaveBeenCalledTimes(2); // failed then retried
    expect(res._unsafeUnwrap().accepted.map((r) => r.url)).toEqual(
      expect.arrayContaining(['wss://a', 'wss://b'])
    );
  });

  it('errors all-failed after exhausting retries', async () => {
    const a = relay('wss://a', reject('nope'));
    const client = fakeClient([a]);

    const res = await publishEvent({ client, event: signedEvent(), retry: fastRetry });

    expect(res.isErr()).toBe(true);
    const error = res._unsafeUnwrapErr();
    expect(error.type).toBe('all-failed');
    expect(a.publish).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('first-ok short-circuits without retrying the failing relay', async () => {
    const good = relay('wss://good', accept);
    const bad = relay('wss://bad', reject());
    const client = fakeClient([good, bad]);

    const res = await publishEvent({
      client,
      event: signedEvent(),
      resolveOn: 'first-ok',
      retry: fastRetry,
    });

    expect(res.isOk()).toBe(true);
    expect(bad.publish).toHaveBeenCalledTimes(1); // not retried once one relay accepted
  });

  it('classifies a timeout failure', async () => {
    const a = relay('wss://a', reject('Publish timed out'));
    const client = fakeClient([a]);

    const res = await publishEvent({ client, event: signedEvent(), retry: fastRetry });
    const error = res._unsafeUnwrapErr();
    expect(error.type).toBe('all-failed');
    if (error.type === 'all-failed') {
      const failure = error.relayResults[0];
      expect(failure.ok).toBe(false);
      if (!failure.ok) expect(failure.reason).toBe('timeout');
    }
  });

  it('errors no-signer when an unsigned event has no signer', async () => {
    const client = fakeClient([relay('wss://a', accept)], null);
    const unsigned: UnsignedNostrEvent = { kind: 1, tags: [], content: '' };

    const res = await publishEvent({ client, event: unsigned, retry: fastRetry });
    expect(res._unsafeUnwrapErr().type).toBe('no-signer');
  });

  it('errors sign-failed when signing throws', async () => {
    const client = fakeClient([relay('wss://a', accept)], {
      sign: () => {
        throw new Error('keystore locked');
      },
    });
    const unsigned: UnsignedNostrEvent = { kind: 1, tags: [], content: '' };

    const res = await publishEvent({ client, event: unsigned, retry: fastRetry });
    expect(res._unsafeUnwrapErr().type).toBe('sign-failed');
  });

  it('errors no-relays when the pool is empty and no relays are given', async () => {
    const client = fakeClient([]);
    const res = await publishEvent({ client, event: signedEvent(), retry: fastRetry });
    expect(res._unsafeUnwrapErr().type).toBe('no-relays');
  });

  it('single-flights concurrent publishes of the same event id', async () => {
    const a = relay('wss://a', accept);
    const client = fakeClient([a]);
    const event = signedEvent('dup');

    const [r1, r2] = await Promise.all([
      publishEvent({ client, event, retry: fastRetry }),
      publishEvent({ client, event, retry: fastRetry }),
    ]);

    expect(r1.isOk()).toBe(true);
    expect(r2.isOk()).toBe(true);
    expect(a.publish).toHaveBeenCalledTimes(1); // deduped
  });

  it('streams terminal per-relay results to onRelayResult', async () => {
    const client = fakeClient([relay('wss://a', accept), relay('wss://b', reject())]);
    const seen: string[] = [];

    await publishEvent({
      client,
      event: signedEvent(),
      retry: { attempts: 0, baseDelayMs: 0, maxDelayMs: 0 },
      onRelayResult: (r) => seen.push(`${r.url}:${r.ok}`),
    });

    expect(seen).toEqual(expect.arrayContaining(['wss://a:true', 'wss://b:false']));
  });
});

/** Drains background fan-out work (microtasks + zero-delay backoff timers). */
const flushBackground = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
};

describe('publishEvent optimistic mode', () => {
  it('resolves ok on the first accept, then retries failed base relays in the background', async () => {
    let badCalls = 0;
    const good = relay('wss://good', accept);
    const bad = relay('wss://bad', () => {
      badCalls += 1;
      return badCalls >= 2 ? Promise.resolve(true) : Promise.reject(new Error('temp'));
    });
    const client = fakeClient([good, bad]);

    const res = await publishEvent({
      client,
      event: signedEvent('opt1'),
      relays: ['wss://good', 'wss://bad'],
      resolveOn: 'optimistic',
      retry: fastRetry,
    });

    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().anyAccepted).toBe(true);

    await flushBackground();
    expect(bad.publish).toHaveBeenCalledTimes(2); // failed round retried in the background
  });

  it('fails fast with no background retries when the first round accepts nowhere', async () => {
    const bad = relay('wss://bad', reject('down'));
    const client = fakeClient([bad]);

    const res = await publishEvent({
      client,
      event: signedEvent('opt2'),
      relays: ['wss://bad'],
      resolveOn: 'optimistic',
      retry: fastRetry,
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('all-failed');

    await flushBackground();
    // No zombie retries: the user keeps the draft and may resubmit.
    expect(bad.publish).toHaveBeenCalledTimes(1);
  });

  it('fans out to background recipient relays once the post is assured', async () => {
    const own = relay('wss://own', accept);
    const recipient = relay('wss://recipient', accept);
    const client = fakeClient([own, recipient]);

    const res = await publishEvent({
      client,
      event: signedEvent('opt3'),
      relays: ['wss://own'],
      backgroundRelays: Promise.resolve(['wss://recipient']),
      resolveOn: 'optimistic',
      retry: fastRetry,
    });

    expect(res.isOk()).toBe(true);
    expect(own.publish).toHaveBeenCalledTimes(1);

    await flushBackground();
    expect(recipient.publish).toHaveBeenCalledTimes(1); // reached off the critical path
  });

  it('settles with an error (never hangs) when relay resolution throws', async () => {
    const client = fakeClient([relay('wss://x', accept)]);

    // If `assured` failed to settle this `await` would hang and time out.
    const res = await publishEvent({
      client,
      event: signedEvent('throw1'),
      get relays(): string[] {
        throw new Error('relay set boom');
      },
      resolveOn: 'optimistic',
      retry: fastRetry,
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('all-failed');
  });

  it('skips background recipient relays when the post failed', async () => {
    const own = relay('wss://own', reject('down'));
    const recipient = relay('wss://recipient', accept);
    const client = fakeClient([own, recipient]);

    const res = await publishEvent({
      client,
      event: signedEvent('opt4'),
      relays: ['wss://own'],
      backgroundRelays: Promise.resolve(['wss://recipient']),
      resolveOn: 'optimistic',
      retry: fastRetry,
    });

    expect(res.isErr()).toBe(true);
    await flushBackground();
    expect(recipient.publish).not.toHaveBeenCalled();
  });
});

describe('publishEvent refusals, first accept and callbacks', () => {
  it('a relay that refuses the event is reported as rejected and not asked again', async () => {
    const a = relay('wss://a', () =>
      Promise.reject(new RelayRefusedError('blocked: timeout policy, not on allowlist'))
    );
    const client = fakeClient([a]);

    const res = await publishEvent({ client, event: signedEvent('refused'), retry: fastRetry });

    const error = res._unsafeUnwrapErr();
    expect(error.type === 'all-failed' && error.relayResults[0]).toMatchObject({
      ok: false,
      reason: 'rejected',
    });
    expect(a.publish).toHaveBeenCalledTimes(1);
  });

  it('a refusal NIP-01 marks as passing (rate-limited, error) is still retried', async () => {
    const a = relay('wss://a', () =>
      Promise.reject(new RelayRefusedError('error: could not connect to the database'))
    );
    const client = fakeClient([a]);

    await publishEvent({ client, event: signedEvent('transient'), retry: fastRetry });

    expect(a.publish).toHaveBeenCalledTimes(3);
  });

  it('first-ok resolves on the first accept while another relay is still silent', async () => {
    const good = relay('wss://good', accept);
    const silent = relay('wss://silent', () => new Promise<boolean>(() => {}));
    const client = fakeClient([good, silent]);

    let settled = false;
    void publishEvent({
      client,
      event: signedEvent('first-ok-fast'),
      resolveOn: 'first-ok',
      retry: fastRetry,
    }).then(() => {
      settled = true;
    });
    await flushBackground();

    expect(settled).toBe(true);
  });

  it('the same event published again after its first accept joins the round still in flight', async () => {
    const good = relay('wss://good', accept);
    let answerSlow!: () => void;
    const slow = relay(
      'wss://slow',
      () => new Promise<boolean>((r) => (answerSlow = () => r(true)))
    );
    const client = fakeClient([good, slow]);
    const event = signedEvent('first-ok-rejoin');
    const opts = { client, event, resolveOn: 'first-ok', retry: fastRetry } as const;

    const first = await publishEvent(opts);
    const again = await publishEvent(opts);

    // A second send to the slow relay would cancel the one it has not answered yet.
    expect(slow.publish).toHaveBeenCalledTimes(1);
    expect(good.publish).toHaveBeenCalledTimes(1);
    expect(again).toBe(first);

    answerSlow();
    await flushBackground();
    await publishEvent(opts);
    expect(good.publish).toHaveBeenCalledTimes(2); // the round is over: a new publish goes out
  });

  it('a throwing onRelayResult still returns a result and keeps retrying', async () => {
    let bCalls = 0;
    const b = relay('wss://b', () => {
      bCalls += 1;
      return bCalls >= 2 ? Promise.resolve(true) : Promise.reject(new Error('temp'));
    });
    const client = fakeClient([relay('wss://a', accept), b]);

    let outcome: 'result' | 'threw';
    try {
      await publishEvent({
        client,
        event: signedEvent('progress-throws'),
        retry: fastRetry,
        onRelayResult: () => {
          throw new Error('progress UI broke');
        },
      });
      outcome = 'result';
    } catch {
      outcome = 'threw';
    }

    expect(outcome).toBe('result');
    expect(b.publish).toHaveBeenCalledTimes(2);
  });

  it('an account switch stops the old account retries and their progress callbacks', async () => {
    let release!: () => void;
    const bad = relay('wss://bad', () => Promise.reject(new Error('temp')));
    const slow = relay(
      'wss://slow',
      () => new Promise<boolean>((resolve) => (release = () => resolve(true)))
    );
    const client = fakeClient([bad, slow]);
    const seen: string[] = [];

    const run = publishEvent({
      client,
      event: signedEvent('switch'),
      retry: fastRetry,
      onRelayResult: (r) => seen.push(r.url),
    });
    await Promise.resolve();
    for (const holder of accountHolders.filter((h) => h.name === 'nostr.publish-in-flight')) {
      await holder.dispose();
    }
    release();
    await run;
    await flushBackground();

    expect(bad.publish).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
  });

  it('an old run finishing does not drop a newer run of the same event from the join map', async () => {
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    let calls = 0;
    const a = relay('wss://a', () => {
      calls += 1;
      return new Promise<boolean>((resolve) => {
        if (calls === 1) releaseOld = () => resolve(true);
        else releaseNew = () => resolve(true);
      });
    });
    const client = fakeClient([a]);
    const event = signedEvent('rejoin');

    const old = publishEvent({ client, event, retry: fastRetry });
    await Promise.resolve();
    for (const holder of accountHolders.filter((h) => h.name === 'nostr.publish-in-flight')) {
      await holder.dispose();
    }
    const newer = publishEvent({ client, event, retry: fastRetry });
    await Promise.resolve();
    releaseOld();
    await old;
    const joined = publishEvent({ client, event, retry: fastRetry });
    releaseNew();
    await Promise.all([newer, joined]);

    expect(a.publish).toHaveBeenCalledTimes(2); // the third call joined the second
  });
});
