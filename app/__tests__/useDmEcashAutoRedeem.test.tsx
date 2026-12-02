/** @jest-environment node */
import { AppState } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { DmEcashAutoRedeemProvider } from '@/features/payments/hooks/useDmEcashAutoRedeem';
import type { DmEnvelopePage } from '@/features/payments/data/dmEnvelopeTypes';
import { useWalletLifecycleStore } from '@/shared/stores/global/walletLifecycleStore';

const mockFetch = jest.fn();
const mockDrain = jest.fn(async () => undefined);
const mockIntake = jest.fn();
/** The check each intake was handed, to ask again later. */
const mockStillCurrent: (() => boolean)[] = [];
let mockQueueHasWork = false;
let mockActiveProfile: string | undefined = 'a'.repeat(64);
let mockHydrated = true;
let mockRetryAt: number | null = null;
let mockDue = false;
const mockHydrationListeners = new Set<() => void>();
let mockLive: ((page: DmEnvelopePage) => void) | undefined;
// Cache hydrations (with their viewer) and decrypts, in the order they ran.
const mockSteps: string[] = [];

jest.mock('@/features/payments/data/dmEnvelopeClient', () => ({
  fetchDmEnvelopes: (params: unknown) => mockFetch(params),
  subscribeDmEnvelopesLive: (_viewer: string, onPage: (page: DmEnvelopePage) => void) => {
    mockLive = onPage;
    return () => undefined;
  },
}));
// One message per envelope, carrying the envelope id, so intake calls can be
// traced back to pages.
jest.mock('@/features/payments/data/dmDecryptPipeline', () => ({
  hydrateDmDecryptCaches: jest.requireActual<
    typeof import('@/features/payments/data/dmDecryptPipeline')
  >('@/features/payments/data/dmDecryptPipeline').hydrateDmDecryptCaches,
  decryptDmEnvelopes: (envelopes: { id: string }[]) =>
    (mockSteps.push('decrypt'), envelopes).map(({ id }) => ({ id })),
}));
jest.mock('@/features/payments/lib/dmEcashIntake', () => ({
  intakeDmEcash: (dm: { id: string }, deps: { stillCurrent: () => boolean }) => {
    mockStillCurrent.push(deps.stillCurrent);
    return mockIntake(dm.id);
  },
}));
jest.mock('@/features/payments/lib/dmEcashRecovery', () => ({
  reconcileParkedMessageEcash: async () => false,
}));
jest.mock('@/features/nearPay/lib/nutDropAutoRedeem', () => ({
  drainNutDropRedeemQueue: () => mockDrain(),
}));
jest.mock('@/shared/stores/global/profileStore', () => ({
  activePubkey: () => mockActiveProfile,
}));
jest.mock('@/shared/lib/cashu/manager', () => ({ CocoManager: { isInitialized: () => false } }));
jest.mock('@/shared/lib/cashu/spentProbe', () => ({ isTokenSpent: jest.fn() }));
jest.mock('@/shared/lib/nostr/giftWrapCache', () => ({
  giftWrapCache: {
    cache: { hydrate: async (viewer: string) => void mockSteps.push(`nip17:${viewer}`) },
  },
}));
jest.mock('@/shared/lib/nostr/nip04Cache', () => ({
  nip04Cache: { hydrate: async (viewer: string) => void mockSteps.push(`nip04:${viewer}`) },
}));
jest.mock('@/shared/lib/protocolIds', () => ({ cashuP2pkPubkeyFromNostrHex: () => '02ab' }));
jest.mock('@/shared/providers/NostrKeysProvider', () => ({
  useNostrKeysContext: () => ({ keys: { pubkey: 'a'.repeat(64), privateKey: 'b'.repeat(64) } }),
}));
// In-memory stand-ins: the real stores persist, and this suite has no storage.
jest.mock('@/shared/stores/global/walletLifecycleStore', () => {
  const { create } = jest.requireActual<typeof import('zustand')>('zustand');
  return { useWalletLifecycleStore: create(() => ({ restoreStatus: 'complete' })) };
});
jest.mock('@/shared/stores/profile/nutDropRedeemQueueStore', () => ({
  useNutDropRedeemQueueStore: {
    getState: () => ({ byTokenHash: {} }),
    persist: {
      hasHydrated: () => mockHydrated,
      getOptions: () => ({ name: 'nut-drop-redeem-queue' }),
      onFinishHydration: (listener: () => void) => {
        mockHydrationListeners.add(listener);
        return () => mockHydrationListeners.delete(listener);
      },
    },
  },
}));
jest.mock('@/features/payments/lib/parkedMessageEcash', () => ({
  hasDrainableMessageEcash: () => mockQueueHasWork,
  nextMessageEcashRetryAt: () => mockRetryAt,
  hasDueMessageEcash: () => mockDue,
}));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: () => ({ isOffline: false }),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: { mockMode: boolean }) => unknown) =>
    select({ mockMode: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A page of envelopes `ids`, each one second older than the last. */
function page(ids: string[], newestSec: number, hasNextPage: boolean): DmEnvelopePage {
  return {
    hasNextPage,
    envelopes: ids.map((id, index) => ({
      id,
      pubkey: 'c'.repeat(64),
      kind: 1059,
      createdAt: newestSec - index,
      content: '',
      tags: [],
    })),
  };
}

let renderer: TestRenderer.ReactTestRenderer;
let foreground: (() => void) | undefined;

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  });
}

async function mount() {
  await act(async () => {
    renderer = TestRenderer.create(<DmEcashAutoRedeemProvider>{null}</DmEcashAutoRedeemProvider>);
  });
  await settle();
}

async function returnToForeground() {
  act(() => foreground?.());
  await settle();
}

const realNow = performance.now;
/** Another 10 ms gone each time, as opening a wrap takes. */
function everyLookAtTheClockIsLater() {
  let now = 0;
  performance.now = () => (now += 10);
}

const requestedUntil = () =>
  mockFetch.mock.calls.map(([params]) => (params as { until?: number }).until);

beforeEach(() => {
  // Page timestamps below are small numbers: far in the past, well outside
  // the gift-wrap backdating window, unless a test says otherwise.
  mockFetch.mockReset();
  mockDrain.mockClear();
  mockIntake.mockReset().mockResolvedValue('not-a-token');
  mockLive = undefined;
  mockSteps.length = 0;
  mockStillCurrent.length = 0;
  mockQueueHasWork = false;
  mockActiveProfile = 'a'.repeat(64);
  mockHydrated = true;
  mockRetryAt = null;
  mockDue = false;
  mockHydrationListeners.clear();
  useWalletLifecycleStore.setState({ restoreStatus: 'complete' });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    foreground = () => listener('active');
    return { remove: jest.fn() };
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  performance.now = realNow;
  jest.restoreAllMocks();
});

describe('reading the message inbox for ecash', () => {
  it('warms both decryption caches for the profile before each pass decrypts', async () => {
    const viewer = 'a'.repeat(64);
    mockFetch.mockResolvedValue(page(['a'], 1000, false));
    await mount();
    expect(mockSteps).toEqual([`nip17:${viewer}`, `nip04:${viewer}`, 'decrypt']);
    mockSteps.length = 0;
    await returnToForeground();
    expect(mockSteps).toEqual([`nip17:${viewer}`, `nip04:${viewer}`, 'decrypt']);
  });

  it('hands the thread back between messages that take long to open', async () => {
    everyLookAtTheClockIsLater();
    const ids = Array.from({ length: 20 }, (_, i) => `wrap ${i}`);
    mockFetch.mockResolvedValue(page(ids, 1000, false));
    const openedPerTurn: number[] = [];
    let counting = true;
    let seen = 0;
    const tick = () => {
      openedPerTurn.push(mockIntake.mock.calls.length - seen);
      seen = mockIntake.mock.calls.length;
      if (counting) setTimeout(tick, 0);
    };
    setTimeout(tick, 0);

    await mount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    counting = false;

    expect(mockIntake.mock.calls.flat()).toEqual(ids);
    expect(Math.max(...openedPerTurn)).toBeLessThanOrEqual(2);
  });

  it('opens no more messages once the account has gone', async () => {
    everyLookAtTheClockIsLater();
    let examined = (_outcome: string) => {};
    mockIntake.mockReturnValueOnce(new Promise((resolve) => (examined = resolve)));
    mockFetch.mockResolvedValue(page(['a', 'b', 'c', 'd'], 1000, false));
    await mount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    act(() => renderer.unmount());
    examined('not-a-token');
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(mockIntake.mock.calls.flat()).toEqual(['a']);
  });

  it('walks back page by page until the inbox ends', async () => {
    mockFetch
      .mockResolvedValueOnce(page(['a', 'b'], 1000, true))
      .mockResolvedValueOnce(page(['c', 'd'], 900, true))
      .mockResolvedValueOnce(page(['e'], 800, false));
    await mount();
    expect(requestedUntil()).toEqual([undefined, 1000, 900]);
    expect(mockIntake.mock.calls.flat()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('redeems what a page brought even when the next page cannot be read', async () => {
    mockIntake.mockResolvedValueOnce('queued');
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockRejectedValueOnce(new Error('relay down'));
    await mount();
    expect(mockDrain).toHaveBeenCalledTimes(1);
  });

  it('starts every pass at the newest message and rereads what a failed pass never reached', async () => {
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockRejectedValueOnce(new Error('relay down'));
    await mount();

    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockResolvedValueOnce(page(['b'], 900, false));
    await returnToForeground();
    // No `until` carried over from the failed pass, and an unchanged first
    // page did not end the walk: the inbox had never been read to its end.
    expect(requestedUntil()).toEqual([undefined, 1001, undefined, 1001]);
    expect(mockIntake.mock.calls.flat()).toContain('b');
  });

  it('stops at the first page with nothing new once the inbox has been read to its end', async () => {
    mockFetch.mockResolvedValueOnce(page(['a', 'b'], 1000, false));
    await mount();
    mockFetch.mockResolvedValue(page(['a', 'b'], 1000, true));
    await returnToForeground();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps reading while pages still hold messages that arrived in the meantime', async () => {
    mockFetch.mockResolvedValueOnce(page(['a'], 1000, false));
    await mount();
    mockFetch
      .mockResolvedValueOnce(page(['z', 'y'], 2000, true))
      .mockResolvedValueOnce(page(['x', 'a'], 1500, true))
      .mockResolvedValue(page(['a'], 1000, true));
    await returnToForeground();
    expect(mockIntake.mock.calls.flat()).toEqual(expect.arrayContaining(['z', 'y', 'x']));
    // Initial pass, then three pages: the third holds nothing new and ends it.
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('drains a live arrival that queued a token', async () => {
    mockFetch.mockResolvedValue(page([], 0, false));
    await mount();
    mockIntake.mockResolvedValueOnce('queued');
    act(() => mockLive?.(page(['live'], 3000, false)));
    await settle();
    expect(mockDrain).toHaveBeenCalledTimes(1);
  });

  it('serves the queue when a pending wallet restore settles', async () => {
    useWalletLifecycleStore.setState({ restoreStatus: 'pending' });
    mockFetch.mockResolvedValue(page([], 0, false));
    await mount();
    mockQueueHasWork = true;
    expect(mockDrain).not.toHaveBeenCalled();
    act(() => {
      useWalletLifecycleStore.setState({ restoreStatus: 'complete' });
    });
    await settle();
    expect(mockDrain).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unknown', 'complete', 1],
    ['pending', 'complete', 1],
    ['in-progress', 'complete', 1],
    ['failed', 'complete', 1],
    ['pending', 'not-needed', 1],
    ['not-needed', 'complete', 0],
    ['pending', 'failed', 0],
    ['pending', 'unknown', 0],
  ] as const)(
    'serves the queue when the restore status moves from %s to %s: %s drain',
    async (from, to, drains) => {
      useWalletLifecycleStore.setState({ restoreStatus: from });
      mockFetch.mockResolvedValue(page([], 0, false));
      await mount();
      mockQueueHasWork = true;
      mockDrain.mockClear();
      act(() => {
        useWalletLifecycleStore.setState({ restoreStatus: to });
      });
      await settle();
      expect(mockDrain).toHaveBeenCalledTimes(drains);
    }
  );

  it('stops when the transport ignores the cursor and returns the same inbox again', async () => {
    // The relay tier answers every request with the whole inbox.
    mockFetch.mockResolvedValue(page(['a', 'b'], 1000, true));
    await mount();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockIntake).toHaveBeenCalledTimes(4);
  });

  it('handles a live arrival between history pages, not after them', async () => {
    let releaseSecondPage: (value: DmEnvelopePage) => void = () => undefined;
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockImplementationOnce(
        () =>
          new Promise<DmEnvelopePage>((resolve) => {
            releaseSecondPage = resolve;
          })
      )
      .mockResolvedValueOnce(page(['c'], 800, false));
    await mount();
    // The walk is waiting on page two. A payment arrives.
    act(() => mockLive?.(page(['live'], 3000, false)));
    await act(async () => {
      releaseSecondPage(page(['b'], 900, true));
    });
    await settle();
    expect(mockIntake.mock.calls.flat()).toEqual(['a', 'b', 'live', 'c']);
  });

  it('reads back through the gift-wrap backdating window before a known page ends a walk', async () => {
    // A wrap delivered just now can be dated two days ago and so sit below
    // messages this session has already read.
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch
      .mockResolvedValueOnce(page(['a'], nowSec - 60, true))
      .mockResolvedValueOnce(page(['old'], 1000, false));
    await mount();

    mockFetch
      .mockResolvedValueOnce(page(['a'], nowSec - 60, true))
      .mockResolvedValueOnce(page(['backdated'], nowSec - 86_400, true))
      .mockResolvedValue(page(['old'], 1000, true));
    await returnToForeground();
    expect(mockIntake.mock.calls.flat()).toContain('backdated');
  });

  it('reads on past a message whose token cannot be handled', async () => {
    // For example a token naming a mint URL the wallet refuses to parse.
    mockIntake.mockRejectedValueOnce(new Error('Invalid mint URL')).mockResolvedValueOnce('queued');
    mockFetch
      .mockResolvedValueOnce(page(['bad', 'good'], 1000, true))
      .mockResolvedValueOnce(page(['older'], 900, false));
    await mount();
    expect(mockIntake.mock.calls.flat()).toEqual(['bad', 'good', 'older']);
    expect(mockDrain).toHaveBeenCalledTimes(1);
  });

  it('reads a message again on the next walk when its intake threw', async () => {
    // A paged inbox, read to its end: without the failure the second walk
    // would stop at the first page, which holds nothing new.
    mockIntake.mockImplementation(async (id: string) => {
      if (id === 'bad') throw new Error('wallet not ready');
      return 'not-a-token';
    });
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockResolvedValueOnce(page(['bad'], 900, false));
    await mount();
    expect(mockFetch).toHaveBeenCalledTimes(2);

    mockIntake
      .mockReset()
      .mockImplementation(async (id: string) => (id === 'bad' ? 'queued' : 'not-a-token'));
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockResolvedValueOnce(page(['bad'], 900, false));
    await returnToForeground();
    expect(mockIntake.mock.calls.flat()).toEqual(['a', 'bad']);
    expect(mockDrain).toHaveBeenCalledTimes(1);

    // Read without failing: later walks stop at the first known page again.
    mockFetch.mockResolvedValue(page(['a'], 1000, true));
    await returnToForeground();
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('reads a live message again on the next walk when its intake threw', async () => {
    mockFetch.mockResolvedValueOnce(page(['a'], 1000, false));
    await mount();
    mockIntake.mockRejectedValueOnce(new Error('wallet not ready'));
    act(() => mockLive?.(page(['live'], 900, false)));
    await settle();

    mockIntake.mockClear();
    mockFetch
      .mockResolvedValueOnce(page(['a'], 1000, true))
      .mockResolvedValueOnce(page(['live'], 900, false));
    await returnToForeground();
    expect(mockIntake.mock.calls.flat()).toEqual(['a', 'live']);
  });

  it('gives up on a message whose intake keeps throwing, so walks stop early again', async () => {
    // For example a token naming a mint URL the wallet refuses to parse.
    mockIntake.mockImplementation(async (id: string) => {
      if (id === 'bad') throw new Error('Invalid mint URL');
      return 'not-a-token';
    });
    const inbox = () =>
      mockFetch
        .mockResolvedValueOnce(page(['a'], 1000, true))
        .mockResolvedValueOnce(page(['bad'], 900, false));
    inbox();
    await mount();
    inbox();
    await returnToForeground();
    inbox();
    await returnToForeground();
    expect(mockIntake.mock.calls.flat().filter((id) => id === 'bad')).toHaveLength(3);

    mockFetch.mockReset().mockResolvedValue(page(['a'], 1000, true));
    await returnToForeground();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a message it gave up on given up while it stays on the first page', async () => {
    mockIntake.mockImplementation(async (id: string) => {
      if (id === 'bad') throw new Error('Invalid mint URL');
      return 'not-a-token';
    });
    mockFetch.mockImplementation(async (params: { until?: number }) =>
      params.until === undefined ? page(['bad', 'a'], 1000, true) : page(['b'], 900, false)
    );
    await mount();
    await returnToForeground();
    await returnToForeground();
    expect(mockIntake.mock.calls.flat().filter((id) => id === 'bad')).toHaveLength(3);

    // Read and failing on every walk, but given up on: each walk stops at the
    // first page, which holds nothing new.
    mockFetch.mockClear();
    await returnToForeground();
    await returnToForeground();
    await returnToForeground();
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('reads nothing until the stored queue has loaded', async () => {
    // Queuing into the empty default would overwrite the stored queue, and
    // the token would then be dropped when the stored map arrives.
    mockHydrated = false;
    mockFetch.mockResolvedValue(page(['a'], 1000, false));
    await mount();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockLive).toBeUndefined();

    mockHydrated = true;
    act(() => mockHydrationListeners.forEach((listener) => listener()));
    await settle();
    expect(mockIntake.mock.calls.flat()).toEqual(['a']);
  });

  it('wakes for a backed-off retry while the app stays open', async () => {
    jest.useFakeTimers();
    try {
      mockFetch.mockResolvedValue(page([], 0, false));
      mockRetryAt = Date.now() + 30_000;
      mockQueueHasWork = true;
      await mount();
      const drainsBefore = mockDrain.mock.calls.length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(31_000);
      });
      expect(mockDrain.mock.calls.length).toBeGreaterThan(drainsBefore);
    } finally {
      jest.useRealTimers();
    }
  });

  it('looks again quickly a few times when a drain leaves due work, then keeps looking slowly', async () => {
    // The drainer returns at once when another drain is running, and that
    // drain may never have seen this token.
    jest.useFakeTimers();
    try {
      mockFetch.mockResolvedValue(page([], 0, false));
      mockQueueHasWork = true;
      mockDue = true;
      await mount();
      const first = mockDrain.mock.calls.length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(7_000);
      });
      expect(mockDrain.mock.calls.length - first).toBe(3);
      // The drain in the way may be a long one: it never goes quiet.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });
      expect(mockDrain.mock.calls.length - first).toBe(5);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('once the profile has been deleted, even while still mounted', () => {
    // Delete All clears the profiles before the runtime restarts. A token
    // filed then would land in unscoped storage and undo the wipe, and a
    // message opened then would be written to the wiped account's cache.
    const opened = () => mockSteps.filter((step) => step === 'decrypt').length;

    it('opens nothing, warms no cache and redeems nothing', async () => {
      mockActiveProfile = undefined;
      mockQueueHasWork = true;
      mockFetch.mockResolvedValue(page(['a'], 1000, false));
      await mount();
      expect(mockSteps).toEqual([]);
      expect(mockIntake).not.toHaveBeenCalled();
      expect(mockDrain).not.toHaveBeenCalled();
    });

    it('stops at the message in hand and redeems nothing after it', async () => {
      everyLookAtTheClockIsLater();
      mockIntake.mockImplementationOnce(async () => {
        mockActiveProfile = undefined;
        mockQueueHasWork = true;
        return 'queued';
      });
      mockFetch.mockResolvedValue(page(['a', 'b', 'c'], 1000, true));
      await mount();
      await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
      expect(opened()).toBe(1);
      // The message in hand is told, so it files nothing either.
      expect(mockStillCurrent.map((current) => current())).toEqual([false]);
      expect(mockDrain).not.toHaveBeenCalled();
      // Nor is the next page asked for.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('opens nothing more when it happens while the thread is handed back', async () => {
      everyLookAtTheClockIsLater();
      let examined = (_outcome: string) => {};
      mockIntake.mockReturnValueOnce(new Promise((resolve) => (examined = resolve)));
      mockFetch.mockResolvedValue(page(['a', 'b'], 1000, false));
      await mount();
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      examined('not-a-token');
      await act(async () => {
        await Promise.resolve();
        mockActiveProfile = undefined;
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(opened()).toBe(1);
    });

    it('reads the whole inbox again if the profile comes back', async () => {
      // The walk that stopped examined nothing past the message in hand.
      mockIntake.mockImplementationOnce(async () => {
        mockActiveProfile = undefined;
        return 'not-a-token';
      });
      mockFetch.mockResolvedValueOnce(page(['a', 'b'], 1000, false));
      await mount();
      mockActiveProfile = 'a'.repeat(64);
      mockIntake.mockClear();
      mockFetch
        .mockResolvedValueOnce(page(['a', 'b'], 1000, true))
        .mockResolvedValueOnce(page(['c'], 900, false));
      await returnToForeground();
      expect(mockIntake.mock.calls.flat()).toEqual(['a', 'b', 'c']);
    });

    it('opens nothing that arrives live', async () => {
      mockFetch.mockResolvedValue(page([], 1000, false));
      await mount();
      mockActiveProfile = undefined;
      mockQueueHasWork = true;
      mockDrain.mockClear();
      act(() => mockLive?.(page(['live'], 1000, false)));
      await settle();
      expect(opened()).toBe(0);
      expect(mockDrain).not.toHaveBeenCalled();
    });
  });
});
