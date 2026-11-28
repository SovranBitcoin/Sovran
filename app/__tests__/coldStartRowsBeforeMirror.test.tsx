/**
 * @jest-environment node
 *
 * Cold start: rows mount before the saved profile mirror has been read.
 *
 * The mirror is not one of the stores the app waits for at launch, so a list
 * can be on screen before its read finishes. In that window the entity cache
 * is empty, and to a row an empty cache looks the same as "nobody has ever
 * fetched this person". The other cold-start tests ask for profiles AFTER the
 * read; these mount the rows BEFORE it, which is what a launch does.
 *
 * The real hooks, data layer, entity cache and metadata store run over an
 * in-memory disk whose read can be held open, and a relay that counts every
 * REQ it is sent.
 */
import { act, renderHook } from '@testing-library/react-native';

import { accountHolders } from '@/shared/lib/account/accountRegistry';
import {
  useNostrProfileMetadata,
  useNostrProfileMetadataMany,
} from '@/shared/hooks/useNostrProfileMetadata';
import { useNostrMetadataCache } from '@/shared/stores/global/nostrMetadataCache';

import { kind0, person } from '../../nostr/__tests__/signedEvents';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const SAVED = Array.from({ length: 50 }, (_, index) => person(400 + index));
const STRANGERS = Array.from({ length: 5 }, (_, index) => person(500 + index));

const mockDisk = new Map<string, string>();
let mockReleaseRead: (() => void) | null = null;
let mockHoldReads = false;
let mockFailReads = false;

/** Every REQ the relay was sent: the authors each one asked for. */
const reqs: string[][] = [];
class CountingRelaySocket {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    queueMicrotask(() => this.onopen?.({}));
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as [string, string, { authors?: string[] }];
    if (frame[0] !== 'REQ') return;
    const authors = frame[2].authors ?? [];
    reqs.push(authors);
    queueMicrotask(() => {
      for (const who of STRANGERS.filter((each) => authors.includes(each.pubkey))) {
        this.onmessage?.({
          data: JSON.stringify([
            'EVENT',
            frame[1],
            kind0(who, { name: 'stranger' }, 1_700_000_000),
          ]),
        });
      }
      this.onmessage?.({ data: JSON.stringify(['EOSE', frame[1]]) });
    });
  }
  close() {}
}

jest.mock('@/shared/lib/logger', () => {
  const quiet: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  quiet.child = () => quiet;
  return {
    log: quiet,
    storeLog: quiet,
    nostrLog: quiet,
    redactError: (error: unknown) => error,
    useQueryResultLogger: () => undefined,
  };
});
jest.mock('@/shared/lib/nostr/nostrTierConfig', () => ({
  getNostrTierConfig: () => ({
    primal: { enabled: false, urls: [] },
    relay: { enabled: true, relays: ['wss://counting-relay.test'] },
  }),
}));
jest.mock('@/shared/stores/global/profileStore', () => {
  const state = { getActiveProfile: () => ({ pubkey: 'a'.repeat(64) }) };
  const useProfileStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
  });
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => state),
  };
});
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: { mockMode: boolean }) => unknown) =>
    select({ mockMode: false }),
}));
jest.mock('@/shared/stores/profile/ownProfileMetadataStore', () => ({
  useOwnProfileMetadataStore: (select: (state: { optimistic: null }) => unknown) =>
    select({ optimistic: null }),
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async (key: string) => {
      if (mockHoldReads) await new Promise<void>((resolve) => (mockReleaseRead = resolve));
      if (mockFailReads) throw new Error('storage unavailable');
      return mockDisk.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => void mockDisk.set(key, value),
    removeItem: async (key: string) => void mockDisk.delete(key),
  }),
}));

const dataLayerHolder = () => accountHolders.find((entry) => entry.name === 'nostr.data-layer')!;

/** What a build that checks signatures saved for these people an hour ago. */
function saveFreshMirror() {
  const byPubkey = Object.fromEntries(
    SAVED.map((who, index) => [
      who.pubkey,
      {
        name: `saved-${index}`,
        fetchedAt: NOW - HOUR,
        createdAt: 1_700_000_000 + index,
        verified: true,
      },
    ])
  );
  mockDisk.set('nostr-metadata-cache', JSON.stringify({ state: { byPubkey }, version: 0 }));
}

async function settle(ms = 200) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

/** Start the mirror's read and hold it open, as a slow AsyncStorage does at launch. */
async function launchWithMirrorStillLoading() {
  mockHoldReads = true;
  const reading = useNostrMetadataCache.persist.rehydrate();
  await settle(0);
  expect(useNostrMetadataCache.persist.hasHydrated()).toBe(false);
  return async () => {
    mockHoldReads = false;
    mockReleaseRead?.();
    await act(async () => {
      await reading;
    });
    await settle();
  };
}

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = CountingRelaySocket;
});
beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: NOW });
  mockHoldReads = false;
  mockFailReads = false;
  mockReleaseRead = null;
  await dataLayerHolder().dispose();
  mockDisk.clear();
  useNostrMetadataCache.setState({ byPubkey: {} });
  await useNostrMetadataCache.persist.rehydrate();
  reqs.length = 0;
});
afterEach(async () => {
  await jest.advanceTimersByTimeAsync(60_000);
  jest.useRealTimers();
});

describe('rows that mount before the saved profiles have been read', () => {
  it('fifty rows of saved, fresh profiles ask the network for nothing, before the read or after it', async () => {
    saveFreshMirror();
    const finishRead = await launchWithMirrorStillLoading();
    const rows = SAVED.map((who) => renderHook(() => useNostrProfileMetadata(who.pubkey)));
    // Several frames pass with the list on screen and the read still open.
    await settle(500);
    expect(reqs).toEqual([]);
    // Nothing to show yet, and no fallback either: the row is still resolving.
    expect(rows[0]!.result.current.metadata).toBeUndefined();
    expect(rows[0]!.result.current.isResolving).toBe(true);

    await finishRead();
    rows.forEach((row, index) => expect(row.result.current.metadata?.name).toBe(`saved-${index}`));
    expect(rows[0]!.result.current.isResolving).toBe(false);
    await settle(5_000);
    expect(reqs).toEqual([]);
    for (const row of rows) row.unmount();
  });

  it('people who are not in the mirror are fetched once the read is done, together, and only they are', async () => {
    saveFreshMirror();
    const finishRead = await launchWithMirrorStillLoading();
    const everyone = [...SAVED, ...STRANGERS];
    const rows = everyone.map((who) => renderHook(() => useNostrProfileMetadata(who.pubkey)));
    await settle(500);
    expect(reqs).toEqual([]);
    await finishRead();
    // One request, for the five the mirror did not have.
    expect(reqs).toHaveLength(1);
    expect([...reqs[0]!].sort()).toEqual(STRANGERS.map((who) => who.pubkey).sort());
    expect(rows.at(-1)!.result.current.metadata?.name).toBe('stranger');
    for (const row of rows) row.unmount();
  });

  it('a list hook mounted before the read does not refetch the saved profiles either', async () => {
    saveFreshMirror();
    const finishRead = await launchWithMirrorStillLoading();
    const pubkeys = SAVED.map((who) => who.pubkey);
    const list = renderHook(() => useNostrProfileMetadataMany(pubkeys));
    await settle(500);
    expect(reqs).toEqual([]);
    await finishRead();
    expect(list.result.current.metadata.get(pubkeys[7]!)?.name).toBe('saved-7');
    await settle(5_000);
    expect(reqs).toEqual([]);
    list.unmount();
  });

  it('a mirror that cannot be read does not leave the rows waiting: they fetch, as one request', async () => {
    mockFailReads = true;
    const finishRead = await launchWithMirrorStillLoading();
    const rows = STRANGERS.map((who) => renderHook(() => useNostrProfileMetadata(who.pubkey)));
    await settle(500);
    expect(reqs).toEqual([]);
    await finishRead();
    expect(reqs).toHaveLength(1);
    expect(rows[0]!.result.current.metadata?.name).toBe('stranger');
    for (const row of rows) row.unmount();
  });

  it('a row that mounts after the read behaves as before: saved and fresh, no request', async () => {
    saveFreshMirror();
    await act(async () => {
      await useNostrMetadataCache.persist.rehydrate();
    });
    const row = renderHook(() => useNostrProfileMetadata(SAVED[3]!.pubkey));
    await settle(500);
    expect(row.result.current.metadata?.name).toBe('saved-3');
    expect(reqs).toEqual([]);
    row.unmount();
  });
});
