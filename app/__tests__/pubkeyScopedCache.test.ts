/**
 * @jest-environment node
 *
 * Characterization of `createPubkeyScopedCache`, the two-tier cache behind the
 * decrypted NIP-17 and NIP-04 message caches: what a hydrate adopts, when
 * entries reach storage, which entries an overflow evicts, what a failed save
 * does, how account removal waits for saves in flight, and that ecash anyone
 * could spend never reaches storage. The real factory runs against an
 * in-memory AsyncStorage; timers are faked.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  createPubkeyScopedCache,
  removePlaintextCaches,
} from '@/shared/lib/cache/createPubkeyScopedCache';
import type { Logger } from '@/shared/lib/logger';
import { accountHolders } from '@/shared/lib/account/accountRegistry';

const mockDisk = new Map<string, string>();

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key: string) => mockDisk.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => void mockDisk.set(key, value)),
    removeItem: jest.fn(async (key: string) => void mockDisk.delete(key)),
  },
}));

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

let prefixCount = 0;
function makeCache(extra: { maxEntries?: number; maxNegEntries?: number; neg?: boolean } = {}) {
  prefixCount += 1;
  const prefix = `test-cache-${prefixCount}`;
  const cache = createPubkeyScopedCache<string>({
    storagePrefix: prefix,
    ...(extra.neg === false ? {} : { storagePrefixNeg: `${prefix}-neg` }),
    maxEntries: extra.maxEntries,
    maxNegEntries: extra.maxNegEntries,
    flushDebounceMs: 1000,
    log: log as unknown as Logger,
    validate: (value: unknown): value is string => typeof value === 'string',
  });
  return {
    cache,
    holder: () => accountHolders.find((h) => h.name === `plaintext-cache:${prefix}`)!,
    key: (scope: string) => `${prefix}:${scope}`,
    negKey: (scope: string) => `${prefix}-neg:${scope}`,
  };
}

const onDisk = (key: string) => JSON.parse(mockDisk.get(key) ?? 'null');

beforeEach(() => {
  jest.useFakeTimers({ now: 1_000_000 });
  mockDisk.clear();
  jest.mocked(AsyncStorage.getItem).mockImplementation(async (key) => mockDisk.get(key) ?? null);
  jest
    .mocked(AsyncStorage.setItem)
    .mockImplementation(async (key, value) => void mockDisk.set(key, value));
  jest.mocked(AsyncStorage.setItem).mockClear();
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async (key) => void mockDisk.delete(key));
});

afterEach(() => {
  jest.useRealTimers();
});

test('hydrate adopts valid saved entries and skips invalid ones', async () => {
  const { cache, key } = makeCache();
  mockDisk.set(
    key(ALICE),
    JSON.stringify({
      ok: { value: 'hello', cachedAt: 5 },
      wrongType: { value: 42, cachedAt: 5 },
      noStamp: { value: 'no stamp' },
      nullEntry: null,
    })
  );
  await cache.hydrate(ALICE);

  expect(cache.get(ALICE, 'ok')).toBe('hello');
  expect(cache.get(ALICE, 'wrongType')).toBeUndefined();
  expect(cache.get(ALICE, 'noStamp')).toBeUndefined();
  expect(cache.get(ALICE, 'nullEntry')).toBeUndefined();
});

test('an unparseable saved blob hydrates as empty without throwing', async () => {
  const { cache, key } = makeCache();
  mockDisk.set(key(ALICE), '{not json');
  await expect(cache.hydrate(ALICE)).resolves.toBeUndefined();
  expect(cache.get(ALICE, 'anything')).toBeUndefined();
});

test('entries are kept per scope', async () => {
  const { cache } = makeCache();
  cache.put(ALICE, 'event-1', 'for alice');

  expect(cache.get(ALICE, 'event-1')).toBe('for alice');
  expect(cache.get(BOB, 'event-1')).toBeUndefined();
});

test('puts are saved together once the debounce passes, under the scope key', async () => {
  const { cache, key } = makeCache();
  cache.put(ALICE, 'event-1', 'one');
  cache.put(ALICE, 'event-2', 'two');
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();

  await jest.advanceTimersByTimeAsync(1000);

  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
  expect(onDisk(key(ALICE))).toEqual({
    'event-1': { value: 'one', cachedAt: 1_000_000 },
    'event-2': { value: 'two', cachedAt: 1_000_000 },
  });
});

test('a put made before hydrate loses to the saved value for the same key', async () => {
  const { cache, key } = makeCache();
  mockDisk.set(key(ALICE), JSON.stringify({ shared: { value: 'from disk', cachedAt: 1 } }));
  cache.put(ALICE, 'shared', 'from memory');
  cache.put(ALICE, 'fresh', 'only in memory');

  await cache.hydrate(ALICE);

  // QUIRK: hydrate writes saved entries over what is already in memory, so a
  // newer in-memory value for the same key is replaced by the older one on
  // disk. A later fix should change this assertion on purpose.
  expect(cache.get(ALICE, 'shared')).toBe('from disk');
  expect(cache.get(ALICE, 'fresh')).toBe('only in memory');
});

test('a second hydrate of a loaded scope does not read storage again', async () => {
  const { cache } = makeCache();
  await cache.hydrate(ALICE);
  const reads = jest.mocked(AsyncStorage.getItem).mock.calls.length;
  await cache.hydrate(ALICE);
  expect(jest.mocked(AsyncStorage.getItem).mock.calls.length).toBe(reads);
});

test('a put on a scope nobody loaded is saved together with what was already there', async () => {
  const { cache, key } = makeCache();
  const saved = { old: { value: 'saved earlier', cachedAt: 5 } };
  mockDisk.set(key(ALICE), JSON.stringify(saved));
  cache.put(ALICE, 'new', 'just decrypted');

  await jest.advanceTimersByTimeAsync(1000);

  expect(onDisk(key(ALICE))).toEqual({
    ...saved,
    new: { value: 'just decrypted', cachedAt: 1_000_000 },
  });
});

test('a save never writes over a saved blob that could not be read', async () => {
  const { cache, key } = makeCache();
  const saved = { old: { value: 'saved earlier', cachedAt: 5 } };
  mockDisk.set(key(ALICE), JSON.stringify(saved));
  let busy = true;
  jest.mocked(AsyncStorage.getItem).mockImplementation(async (k) => {
    if (busy && k === key(ALICE)) throw new Error('storage busy');
    return mockDisk.get(k) ?? null;
  });

  await cache.hydrate(ALICE);
  cache.put(ALICE, 'first', 'one');
  await jest.advanceTimersByTimeAsync(1000);
  expect(cache.get(ALICE, 'first')).toBe('one');
  expect(onDisk(key(ALICE))).toEqual(saved);

  // The next save reads again; once that works, old and new are saved together.
  busy = false;
  cache.put(ALICE, 'second', 'two');
  await jest.advanceTimersByTimeAsync(1000);
  expect(cache.get(ALICE, 'old')).toBe('saved earlier');
  expect(onDisk(key(ALICE))).toEqual({
    ...saved,
    first: { value: 'one', cachedAt: 1_000_000 },
    second: { value: 'two', cachedAt: 1_001_000 },
  });
});

test('going one over the cap evicts the oldest tenth of the cap', async () => {
  const { cache } = makeCache({ maxEntries: 20 });
  for (let i = 0; i < 20; i += 1) {
    jest.setSystemTime(1_000_000 + i);
    cache.put(ALICE, `e${i}`, `v${i}`);
  }
  expect(cache.get(ALICE, 'e0')).toBe('v0');

  jest.setSystemTime(2_000_000);
  cache.put(ALICE, 'e20', 'v20');

  // 21 entries over a cap of 20: floor(20 * 0.1) = 2 oldest go.
  expect(cache.get(ALICE, 'e0')).toBeUndefined();
  expect(cache.get(ALICE, 'e1')).toBeUndefined();
  expect(cache.get(ALICE, 'e2')).toBe('v2');
  expect(cache.get(ALICE, 'e20')).toBe('v20');
});

test('with a cap under 10 an overflow evicts nothing and the cache keeps growing', () => {
  const { cache } = makeCache({ maxEntries: 5 });
  for (let i = 0; i < 8; i += 1) cache.put(ALICE, `e${i}`, `v${i}`);

  // QUIRK: floor(5 * 0.1) is 0, so a small cap is never enforced.
  for (let i = 0; i < 8; i += 1) expect(cache.get(ALICE, `e${i}`)).toBe(`v${i}`);
});

test('a failed save stays dirty and is written by the next scheduled save', async () => {
  const { cache, key } = makeCache();
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
  cache.put(ALICE, 'event-1', 'one');
  await jest.advanceTimersByTimeAsync(1000);
  expect(mockDisk.has(key(ALICE))).toBe(false);
  expect(log.warn).toHaveBeenCalledWith(
    expect.stringContaining('.flush_failed'),
    expect.anything()
  );

  // Nothing retries on its own…
  await jest.advanceTimersByTimeAsync(5000);
  expect(mockDisk.has(key(ALICE))).toBe(false);

  // …the next write's save carries the earlier entry too.
  cache.markFailed(ALICE, 'bad-event');
  await jest.advanceTimersByTimeAsync(1000);
  expect(onDisk(key(ALICE))).toEqual({ 'event-1': { value: 'one', cachedAt: 1_000_000 } });
});

test('failed keys are remembered and saved in their own blob', async () => {
  const { cache, key, negKey } = makeCache();
  expect(cache.isKnownFailed(ALICE, 'bad')).toBe(false);
  cache.markFailed(ALICE, 'bad');
  expect(cache.isKnownFailed(ALICE, 'bad')).toBe(true);
  expect(cache.isKnownFailed(BOB, 'bad')).toBe(false);

  await jest.advanceTimersByTimeAsync(1000);
  expect(onDisk(negKey(ALICE))).toEqual({ bad: 1_000_000 });
  expect(mockDisk.has(key(ALICE))).toBe(false);
});

test('without a negative prefix failed keys are never remembered', () => {
  const { cache } = makeCache({ neg: false });
  cache.markFailed(ALICE, 'bad');
  expect(cache.isKnownFailed(ALICE, 'bad')).toBe(false);
});

test('a switch saves what was decrypted in the last debounce window before dropping it', async () => {
  const { cache, holder, key, negKey } = makeCache();
  cache.put(ALICE, 'event-1', 'just decrypted');
  cache.markFailed(ALICE, 'bad-1');

  await holder().dispose();

  expect(onDisk(key(ALICE))).toEqual({
    'event-1': { value: 'just decrypted', cachedAt: 1_000_000 },
  });
  expect(onDisk(negKey(ALICE))).toEqual({ 'bad-1': 1_000_000 });
  expect(holder().inspect!()).toBe(true);
  expect(cache.get(ALICE, 'event-1')).toBeUndefined();
});

test('clear empties memory, cancels the pending save and removes both blobs', async () => {
  const { cache, key, negKey } = makeCache();
  mockDisk.set(key(ALICE), JSON.stringify({ old: { value: 'x', cachedAt: 1 } }));
  mockDisk.set(negKey(ALICE), JSON.stringify({ bad: 1 }));
  cache.put(ALICE, 'event-1', 'one');

  await cache.clear(ALICE);
  await jest.advanceTimersByTimeAsync(1000);

  expect(cache.get(ALICE, 'event-1')).toBeUndefined();
  expect(mockDisk.has(key(ALICE))).toBe(false);
  expect(mockDisk.has(negKey(ALICE))).toBe(false);
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
});

test('removing an account waits for a save in flight, then deletes only that account’s blobs', async () => {
  const { cache, key, negKey } = makeCache();
  cache.put(BOB, 'event-b', 'bob');
  await jest.advanceTimersByTimeAsync(1000);

  let finishSave: () => void = () => {};
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(
    (k, v) =>
      new Promise<void>((resolve) => {
        finishSave = () => {
          mockDisk.set(k, v);
          resolve();
        };
      })
  );
  cache.put(ALICE, 'event-a', 'alice');
  await jest.advanceTimersByTimeAsync(1000);

  let removed = false;
  const removal = removePlaintextCaches(ALICE).then(() => {
    removed = true;
  });
  await jest.advanceTimersByTimeAsync(0);
  expect(removed).toBe(false);

  finishSave();
  await removal;

  expect(mockDisk.has(key(ALICE))).toBe(false);
  expect(mockDisk.has(negKey(ALICE))).toBe(false);
  expect(onDisk(key(BOB))).toEqual({ 'event-b': { value: 'bob', cachedAt: 1_000_000 } });
  expect(cache.get(ALICE, 'event-a')).toBeUndefined();
});

const TOKEN = 'cashuBo2F0gaJhaUgA1234567890abcdef';

test.each([
  ['a message that is a token', TOKEN],
  ['a token inside a sentence', `here you go: ${TOKEN} enjoy`],
  ['a token glued to the word before it', `tok_${TOKEN}`],
  ['a token whose prefix changed case', `CASHUB${TOKEN.slice(6)}`],
  ['an older cashuA token', 'cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8v'],
  ['a payment-request reply carrying proofs', '{"id":"1","mint":"https://m","proofs":[]}'],
  // JSON may spell any character as an escape; a reader that parses it sees the plain word.
  ['a reply whose proofs key is spelled with an escape', '{"mint":"https://m","pr\\u006fofs":[]}'],
  ['a token spelled with an escape inside JSON', `{"memo":"cashu\\u0042${TOKEN.slice(6)}"}`],
  [
    'a reply carried as a string inside JSON',
    '{"data":"{\\"mint\\":\\"https://m\\",\\"proofs\\":[]}"}',
  ],
  [
    'JSON nested too deep to look through',
    `${'['.repeat(100_000)}{"pr\\u006fofs":[]}${']'.repeat(100_000)}`,
  ],
])('%s stays in memory and is never saved', async (_name, message) => {
  const { cache, key } = makeCache();
  cache.put(ALICE, 'plain', 'see you at noon');
  cache.put(ALICE, 'money', message);

  await jest.advanceTimersByTimeAsync(1000);

  expect(cache.get(ALICE, 'money')).toBe(message);
  expect(Object.keys(onDisk(key(ALICE)))).toEqual(['plain']);
  expect([...mockDisk.values()].join()).not.toContain(message);
});

test('a token anywhere inside a saved object keeps the whole entry off storage', async () => {
  prefixCount += 1;
  const prefix = `test-cache-${prefixCount}`;
  const cache = createPubkeyScopedCache<{ content: string; tags: string[][] }>({
    storagePrefix: prefix,
    log: log as unknown as Logger,
    validate: (value: unknown): value is { content: string; tags: string[][] } => !!value,
  });
  cache.put(ALICE, 'tagged', {
    content: 'thanks',
    tags: [
      ['p', BOB],
      ['token', TOKEN],
    ],
  });
  cache.put(ALICE, 'plain', { content: 'thanks', tags: [['p', BOB]] });

  await jest.advanceTimersByTimeAsync(1000);

  expect(Object.keys(onDisk(`${prefix}:${ALICE}`))).toEqual(['plain']);
});

test('hydrate does not adopt a saved entry that holds a token', async () => {
  const { cache, key } = makeCache();
  mockDisk.set(
    key(ALICE),
    JSON.stringify({
      plain: { value: 'hello', cachedAt: 5 },
      money: { value: TOKEN, cachedAt: 5 },
    })
  );
  await cache.hydrate(ALICE);

  expect(cache.get(ALICE, 'plain')).toBe('hello');
  expect(cache.get(ALICE, 'money')).toBeUndefined();

  // The copy an earlier release saved is not erased on load. It goes with the
  // next save, which the message itself causes when it is decrypted again.
  expect(mockDisk.get(key(ALICE))).toContain(TOKEN);
  cache.put(ALICE, 'money', TOKEN);
  await jest.advanceTimersByTimeAsync(1000);
  expect(mockDisk.get(key(ALICE))).not.toContain(TOKEN);
  expect(Object.keys(onDisk(key(ALICE)))).toEqual(['plain']);
});

test('removing an account still clears the other caches when one of them fails', async () => {
  const first = makeCache();
  const second = makeCache();
  mockDisk.set(first.key(ALICE), JSON.stringify({ a: { value: 'first', cachedAt: 1 } }));
  mockDisk.set(second.key(ALICE), JSON.stringify({ b: { value: 'second', cachedAt: 1 } }));
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async (k) => {
    if (k === first.key(ALICE)) throw new Error('storage busy');
    mockDisk.delete(k);
  });

  await expect(removePlaintextCaches(ALICE)).rejects.toThrow('storage busy');

  expect(mockDisk.has(second.key(ALICE))).toBe(false);
  // The failure is reported, so account removal stops and a retry clears the rest.
  expect(mockDisk.has(first.key(ALICE))).toBe(true);
});
