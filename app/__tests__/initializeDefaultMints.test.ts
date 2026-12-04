import { initializeDefaultMints } from '@/shared/lib/cashu/initializeDefaultMints';
import { markHydrationFailed, markHydrationStarted } from '@/shared/lib/persist/hydrationOutcome';
import { useDefaultMintSetupStore } from '@/shared/stores/runtime/defaultMintSetupStore';

const mockSelection: { selectedMint?: string } = {};
const mockSetSelectedMint = jest.fn((url: string) => {
  mockSelection.selectedMint = url;
});
/** The mint store's read of its saved row: finished unless a test holds it back. */
const mockSaved = { loaded: true, onLoaded: new Set<() => void>() };
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: {
    getState: () => ({ ...mockSelection, setSelectedMint: mockSetSelectedMint }),
    persist: {
      hasHydrated: () => mockSaved.loaded,
      onFinishHydration: (listener: () => void) => {
        mockSaved.onLoaded.add(listener);
        return () => mockSaved.onLoaded.delete(listener);
      },
      getOptions: () => ({ name: 'mint-store' }),
    },
  },
}));
/** The saved row arrives, holding `selectedMint` when the person had chosen one. */
function finishLoading(selectedMint?: string) {
  mockSelection.selectedMint = selectedMint;
  mockSaved.loaded = true;
  for (const listener of [...mockSaved.onLoaded]) listener();
}
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
jest.mock('@/shared/lib/logger', () => ({
  log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  mintUrlLogFields: () => ({}),
}));

const MINIBITS = 'https://mint.minibits.cash/Bitcoin';
const EXPECTED_MINTS = [
  MINIBITS,
  'https://mint.macadamia.cash',
  'https://antifiat.cash',
  'https://mint.cubabitcoin.org',
];

function manager() {
  const trusted = new Set<string>();
  return {
    mint: {
      isTrustedMint: jest.fn(async (url: string) => trusted.has(url)),
      addMint: jest.fn(async (url: string, _options: { trusted: true }) => {
        trusted.add(url);
      }),
    },
  };
}

beforeEach(() => {
  mockSelection.selectedMint = undefined;
  mockSaved.loaded = true;
  mockSaved.onLoaded.clear();
  markHydrationStarted('mint-store');
  mockSetSelectedMint.mockClear();
  useDefaultMintSetupStore.setState({ settled: false });
});

it('loads Numo’s four mints and selects Minibits on a fresh profile', async () => {
  const client = manager();
  await initializeDefaultMints(client, () => true);
  expect(client.mint.addMint.mock.calls).toEqual(
    EXPECTED_MINTS.map((url) => [url, { trusted: true }])
  );
  expect(mockSetSelectedMint).toHaveBeenCalledWith(MINIBITS);
});

it('preserves an existing selection, including a previously selected Sovran mint', async () => {
  mockSelection.selectedMint = 'https://mint.sovran.money';
  await initializeDefaultMints(manager(), () => true);
  expect(mockSetSelectedMint).not.toHaveBeenCalled();
  expect(mockSelection.selectedMint).toBe('https://mint.sovran.money');
});

it('continues after an unavailable mint and selects the first default that is trusted', async () => {
  jest.useFakeTimers();
  try {
    const client = manager();
    const add = client.mint.addMint.getMockImplementation()!;
    client.mint.addMint.mockImplementation(async (url, options) => {
      if (url === MINIBITS) throw new Error('unavailable');
      return add(url, options);
    });
    const done = initializeDefaultMints(client, () => true);
    await jest.runAllTimersAsync();
    await done;
    // Every default is tried at once; Minibits is then tried a second time.
    expect(client.mint.addMint.mock.calls.map(([url]) => url)).toEqual([
      ...EXPECTED_MINTS,
      MINIBITS,
    ]);
    // Minibits never became trusted, so it is never selected; the next
    // default that is trusted is, rather than leaving the wallet without one.
    expect(mockSetSelectedMint).toHaveBeenCalledTimes(1);
    expect(mockSetSelectedMint).toHaveBeenCalledWith(EXPECTED_MINTS[1]);
    expect(useDefaultMintSetupStore.getState().settled).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it('does not overwrite a user selection made during the last trust check', async () => {
  const client = manager();
  let checks = 0;
  client.mint.isTrustedMint.mockImplementation(async () => {
    if (++checks === EXPECTED_MINTS.length) mockSelection.selectedMint = 'https://chosen.example';
    return true;
  });
  await initializeDefaultMints(client, () => true);
  expect(mockSetSelectedMint).not.toHaveBeenCalled();
  expect(mockSelection.selectedMint).toBe('https://chosen.example');
});

it('does not change selection after its profile becomes stale during the trust check', async () => {
  const client = manager();
  let live = true;
  let checks = 0;
  client.mint.isTrustedMint.mockImplementation(async () => {
    if (++checks === EXPECTED_MINTS.length) live = false;
    return true;
  });
  await initializeDefaultMints(client, () => live);
  expect(mockSetSelectedMint).not.toHaveBeenCalled();
});

it('does no work for a stale manager', async () => {
  const client = manager();
  await initializeDefaultMints(client, () => false);
  expect(client.mint.isTrustedMint).not.toHaveBeenCalled();
  expect(client.mint.addMint).not.toHaveBeenCalled();
  expect(mockSetSelectedMint).not.toHaveBeenCalled();
});

it('settles and selects without asking the trust store again', async () => {
  // Every default is trusted already; any further lookup would never answer.
  const client = manager();
  let checks = 0;
  client.mint.isTrustedMint.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        if (++checks <= EXPECTED_MINTS.length) resolve(true);
      })
  );
  const finished = jest.fn();
  void initializeDefaultMints(client, () => true).then(finished);
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(finished).toHaveBeenCalled();
  expect(useDefaultMintSetupStore.getState().settled).toBe(true);
  expect(mockSetSelectedMint).toHaveBeenCalledWith(MINIBITS);
  expect(client.mint.isTrustedMint).toHaveBeenCalledTimes(EXPECTED_MINTS.length);
});

it('settles without a selection when no default could be trusted', async () => {
  jest.useFakeTimers();
  try {
    const client = manager();
    client.mint.addMint.mockRejectedValue(new Error('unavailable'));
    const done = initializeDefaultMints(client, () => true);
    await jest.runAllTimersAsync();
    await done;
    expect(mockSetSelectedMint).not.toHaveBeenCalled();
    expect(useDefaultMintSetupStore.getState().settled).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it('adds the defaults side by side, so one that never answers holds back none of the others', async () => {
  jest.useFakeTimers();
  try {
    const client = manager();
    const add = client.mint.addMint.getMockImplementation()!;
    client.mint.addMint.mockImplementation((url, options) =>
      url === MINIBITS ? new Promise<void>(() => {}) : add(url, options)
    );
    const finished = jest.fn();
    void initializeDefaultMints(client, () => true).then(finished);

    // No time has passed: the other three are already asked and trusted.
    await flush();
    expect(client.mint.addMint.mock.calls.map(([url]) => url)).toEqual(EXPECTED_MINTS);

    // One mint's two bounded attempts (10 s, 0.75 s apart) is the whole wait.
    await jest.advanceTimersByTimeAsync(20_750);
    expect(finished).toHaveBeenCalled();
    expect(mockSetSelectedMint).toHaveBeenCalledWith(EXPECTED_MINTS[1]);
  } finally {
    jest.useRealTimers();
  }
});

describe('a saved mint choice that has not loaded yet', () => {
  it('is waited for and kept', async () => {
    mockSaved.loaded = false;
    const finished = jest.fn();
    void initializeDefaultMints(manager(), () => true).then(finished);
    await flush();

    expect(mockSetSelectedMint).not.toHaveBeenCalled();
    expect(useDefaultMintSetupStore.getState().settled).toBe(false);

    finishLoading('https://chosen.example');
    await flush();

    expect(finished).toHaveBeenCalled();
    expect(mockSetSelectedMint).not.toHaveBeenCalled();
    expect(mockSelection.selectedMint).toBe('https://chosen.example');
    expect(useDefaultMintSetupStore.getState().settled).toBe(true);
  });

  it('gives way to a default when the saved data holds no choice', async () => {
    mockSaved.loaded = false;
    const done = initializeDefaultMints(manager(), () => true);
    await flush();
    finishLoading();
    await done;

    expect(mockSetSelectedMint).toHaveBeenCalledWith(MINIBITS);
  });

  it('is not written over when the saved data cannot be read', async () => {
    mockSaved.loaded = false;
    const done = initializeDefaultMints(manager(), () => true);
    await flush();
    markHydrationFailed('mint-store');
    await done;

    expect(mockSetSelectedMint).not.toHaveBeenCalled();
    expect(useDefaultMintSetupStore.getState().settled).toBe(true);
  });

  it('stops being waited for after 10 s, without a pick, so startup carries on', async () => {
    jest.useFakeTimers();
    try {
      mockSaved.loaded = false;
      const finished = jest.fn();
      void initializeDefaultMints(manager(), () => true).then(finished);
      await jest.advanceTimersByTimeAsync(9_999);
      expect(finished).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalled();
      expect(mockSetSelectedMint).not.toHaveBeenCalled();
      expect(useDefaultMintSetupStore.getState().settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
