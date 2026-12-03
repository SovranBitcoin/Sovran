/**
 * @jest-environment node
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ok } from 'neverthrow';
import { discoverMints } from '@/shared/lib/apiClient';

import { SettingsRecoveryScreen } from '@/features/settings/screens/SettingsRecoveryScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// These isolated screen tests omit the app's SafeAreaProvider.
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }),
}));

const MINT_URL = 'https://mint.sovran.money';
// Real NUT-02 v1 ids — the screen now skips keysets whose id is not 16 or 66
// hex chars, matching the keyset ID wire format.
const KEYSET_A = '00988fbe749ca4d1';
const KEYSET_B = '00107937db0cc865';
let mockMints = [{ mintUrl: MINT_URL, mintInfo: { name: 'Sovran Mint' } }];
const mockLoadMints = jest.fn(async () => undefined);
const mockAddMint = jest.fn(async () => ({
  mint: { mintUrl: MINT_URL },
  keysets: [
    { id: KEYSET_A, unit: 'sat' },
    { id: KEYSET_B, unit: 'sat' },
  ],
}));
const mockRestoreKeyset = jest.fn(async () => undefined);
const mockBalancesByMint = jest.fn(async () => ({ [MINT_URL]: { total: 0 } }));
const mockListPending = jest.fn(async () => []);
const mockSetRestoreStatus = jest.fn();
jest.mock('@/features/mint', () => ({
  useMintManagement: () => ({ mints: mockMints, loadMints: mockLoadMints }),
}));

jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: {
    getInstance: () => ({
      wallet: { balances: { byMint: mockBalancesByMint } },
      mint: { addMint: mockAddMint, untrustMint: jest.fn(async () => undefined) },
      ops: { mint: { listPending: mockListPending } },
    }),
  },
}));

jest.mock('@/shared/lib/cashu/managerInternals', () => ({
  // Keep the pure predicates real so the test exercises the actual NUT-02
  // validation and error classification rather than a stub of them.
  ...jest.requireActual<typeof import('@/shared/lib/cashu/managerInternals')>(
    '@/shared/lib/cashu/managerInternals'
  ),
  deleteMintOperation: jest.fn(async () => undefined),
  restoreKeysetForMint: (...args: unknown[]) => mockRestoreKeyset(...(args as [])),
  probeMintForHistory: jest.fn(async () => false),
}));

jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: (selector: (s: unknown) => unknown) =>
    selector({ setRestoreStatus: mockSetRestoreStatus }),
}));

// Reanimated's useFrameCallback has no UI thread under @jest-environment node.
jest.mock('@/shared/ui/composed/ElapsedSeconds', () => ({ ElapsedSeconds: () => null }));

jest.mock('@cashu/coco-react', () => ({
  useBalanceContext: () => ({ balances: { byMint: { [MINT_URL]: { total: 0 } } } }),
}));

jest.mock('@sovranbitcoin/schemas', () => ({
  MintListResponse: {},
  parseWith: jest.fn(() => jest.fn()),
}));

jest.mock('@/shared/lib/apiClient', () => ({ discoverMints: jest.fn() }));
// No account Nostr client here: backup discovery is skipped.
jest.mock('@/runtime/nostrClient', () => ({
  useNostrClient: () => ({ client: undefined, isInitialized: false }),
}));
jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  apiLog: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  mintUrlLogFields: jest.fn(() => ({ mintHost: 'mint.example', mintHash: 'mock-hash' })),
  redactError: (e: unknown) => e,
  useLifecycleLogger: jest.fn(),
}));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) =>
    typeof tokens === 'string' ? 'white' : tokens.map(() => 'white'),
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('@/navigation/headerItems', () => ({ clearGlassHeaderLeftItems: jest.fn(() => ({})) }));
jest.mock('expo-router', () => ({
  useNavigation: () => ({ setOptions: jest.fn(), addListener: jest.fn(() => jest.fn()) }),
}));
jest.mock('@/shared/lib/popup', () => ({ staticPopup: jest.fn(), paramPopup: jest.fn() }));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string) => color,
}));

jest.mock('@/shared/ui/composed/SlideToConfirm', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    SlideToConfirm: ({ onConfirm, testID }: { onConfirm: () => Promise<void>; testID?: string }) =>
      ReactActual.createElement('MockSlideToConfirm', {
        testID,
        onConfirm,
      }),
  };
});
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@/shared/ui/primitives/Text', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    Text: ({ children }: React.PropsWithChildren) =>
      ReactActual.createElement('MockText', null, children),
  };
});
jest.mock('@/shared/ui/primitives/View/VStack', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    VStack: ({ children }: React.PropsWithChildren) =>
      ReactActual.createElement('MockVStack', null, children),
  };
});
jest.mock('@/shared/ui/primitives/View/HStack', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    HStack: ({ children }: React.PropsWithChildren) =>
      ReactActual.createElement('MockHStack', null, children),
  };
});
jest.mock('@/shared/ui/primitives/View/View', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    View: ({ children }: React.PropsWithChildren) =>
      ReactActual.createElement('MockView', null, children),
  };
});
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: () => null }));
jest.mock('@/shared/blocks/status', () => ({
  LoadingIndicator: () => null,
  // Real mapper — the rows render through the same checkpoint vocabulary the
  // payment timeline uses, and stubbing it would hide a bad status mapping.
  mapCheckpointStatusToIndicator: jest.requireActual<
    typeof import('@/shared/blocks/status/mapCheckpointStatus')
  >('@/shared/blocks/status/mapCheckpointStatus').mapCheckpointStatusToIndicator,
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));

jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'MockButton' }));
jest.mock('@/shared/ui/composed/Surface', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    Surface: ({ children }: React.PropsWithChildren) =>
      ReactActual.createElement('MockSurface', null, children),
  };
});

const mockReclaimRoutstrBalances = jest.fn();
jest.mock('@/shared/lib/routstr/reclaim', () => ({
  reclaimRoutstrBalances: () => mockReclaimRoutstrBalances(),
  recoverPendingPaymentsDetailed: jest.fn(async () => ({
    recovered: 0,
    retryable: 0,
    unknownIssuer: 0,
    spentReplay: 0,
  })),
  recoverSdkRecords: jest.fn(async () => ({
    collected: 0,
    retryable: 0,
    unknownIssuer: 0,
    spentReplay: 0,
  })),
  readSdkRecoveryRecords: jest.fn(async () => ({})),
  countSdkRecords: () => ({ total: 0, unknownIssuer: 0 }),
}));

describe('SettingsRecoveryScreen gate confirmation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMints = [{ mintUrl: MINT_URL, mintInfo: { name: 'Sovran Mint' } }];
    // clearAllMocks does not drop implementations, so a persistent
    // mockRejectedValue in one test would silently leak into the next.
    mockRestoreKeyset.mockReset();
    mockRestoreKeyset.mockResolvedValue(undefined);
    mockAddMint.mockReset();
    mockAddMint.mockResolvedValue({
      mint: { mintUrl: MINT_URL },
      keysets: [
        { id: KEYSET_A, unit: 'sat' },
        { id: KEYSET_B, unit: 'sat' },
      ],
    });
  });

  it.each([false, true])(
    'gateMode=%s exposes recovery without crypto development controls',
    async (gateMode) => {
      let renderer: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode={gateMode} />);
      });
      expect(renderer!.root.findAllByProps({ testID: 'recovery-benchmark' })).toHaveLength(0);
      expect(
        renderer!.root.findAllByProps({ testID: 'recovery-native-crypto-toggle' })
      ).toHaveLength(0);
      expect(
        renderer!.root.findAllByProps({ testID: 'recovery-search-all-toggle' }).length
      ).toBeGreaterThan(0);
      const texts = renderer!.root
        .findAll((node) => node.type === ('MockText' as unknown))
        .map((node) => node.props.children);
      expect(texts).toContain(gateMode ? 'Welcome back' : 'Recover ecash');
      expect(renderer!.root.findAllByProps({ testID: 'recovery-cancel' }).length > 0).toBe(
        !gateMode
      );
      await act(async () => renderer!.unmount());
    }
  );

  it('disables Continue when every mint was skipped with zero successes', async () => {
    mockAddMint.mockResolvedValueOnce({
      mint: { mintUrl: MINT_URL },
      keysets: [{ id: 'legacy-keyset', unit: 'sat' }],
    });
    const onComplete = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={onComplete} />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });
    const button = renderer!.root.findByProps({ testID: 'recovery-continue' });
    expect(button.props.disabled).toBe(true);
    button.props.onPress();
    expect(onComplete).not.toHaveBeenCalled();
    expect(mockRestoreKeyset).not.toHaveBeenCalled();
  });

  it('allows Continue when discovery finishes with no mints holding history', async () => {
    mockMints = [];
    jest.mocked(discoverMints).mockResolvedValueOnce(
      ok({
        mints: [
          {
            mintUrl: 'https://discovered.example',
            hasAudit: true,
            state: 'OK',
            averageScore: null,
            reviewCount: 0,
          },
        ],
      })
    );
    const onComplete = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={onComplete} />);
    });
    await act(async () => {
      renderer!.root
        .findByProps({ testID: 'recovery-search-all-toggle' })
        .props.onSelectedChange(true);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });
    const button = renderer!.root.findByProps({ testID: 'recovery-continue' });
    expect(button.props.disabled).toBe(false);
    await act(async () => {
      button.props.onPress();
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(mockAddMint).not.toHaveBeenCalled();
    await act(async () => renderer!.unmount());
  });

  it('never completes a cancelled run, even when the mint in flight succeeds', async () => {
    let release: () => void = () => {};
    mockRestoreKeyset.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (release = () => resolve(undefined)))
    );
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    let run: Promise<void>;
    await act(async () => {
      run = renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
      await Promise.resolve();
    });
    await act(async () => {
      renderer!.root.findByProps({ testID: 'recovery-stop' }).props.onPress();
    });
    await act(async () => {
      release();
      await run!;
    });
    expect(renderer!.root.findAllByProps({ testID: 'recovery-continue' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ testID: 'recovery-swipe' })).toBeDefined();
    const texts = renderer!.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);
    expect(texts).toContain('Recovery stopped');
    expect(texts).not.toContain('Recovery Complete');
  });

  it('keeps Recovery Complete visible until the user presses Continue', async () => {
    const onComplete = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={onComplete} />);
    });

    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });

    // Every keyset the mint advertises is restored individually — that is what
    // makes per-keyset progress and per-keyset failure reporting possible.
    expect(mockAddMint).toHaveBeenCalledWith(MINT_URL, { trusted: true });
    expect(mockRestoreKeyset).toHaveBeenCalledTimes(2);
    expect(mockRestoreKeyset).toHaveBeenCalledWith(expect.anything(), {
      mintUrl: MINT_URL,
      keysetId: KEYSET_A,
      unit: 'sat',
    });
    expect(
      renderer!.root
        .findAll((node) => node.type === ('MockText' as unknown))
        .some((node) => node.props.children === 'Recovery Complete')
    ).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    act(() => {
      renderer!.root.find((node) => node.type === ('MockButton' as unknown)).props.onPress();
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('never writes restoreStatus itself — only the gate owns that flag', async () => {
    // Writing 'in-progress' here once pinned users to the recovery gate on
    // every launch: AppGate blocks on that value and a Settings-initiated run
    // has nothing that clears it afterwards.
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={jest.fn()} />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });

    expect(mockSetRestoreStatus).not.toHaveBeenCalled();
  });

  it('reports a mint as failed when one of its keysets fails', async () => {
    mockRestoreKeyset.mockRejectedValueOnce(new Error('mint offline'));

    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={jest.fn()} />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });

    // A failed known mint must NOT report as a clean recovery. This used to be
    // written as `success: true` unconditionally, which made the whole error
    // state unreachable.
    const texts = renderer!.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);
    expect(texts).not.toContain('Recovery Complete');
    expect(texts).toContain('Recovery Failed');
  });

  it('treats already-present proofs as recovered, so a second run is not a failure', async () => {
    // Exactly what coco throws when every restored proof is already stored.
    mockRestoreKeyset.mockRejectedValue(
      new Error('Proof with secret already exists: 038a8dbbaa1708e0')
    );

    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={jest.fn()} />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });

    const texts = renderer!.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);
    expect(texts).toContain('Recovery Complete');
    expect(texts).not.toContain('Recovery Failed');
  });

  it('skips keysets whose id is not a NUT-02 id instead of failing the mint', async () => {
    // The shape mint.minibits.cash actually serves alongside real ones.
    const mixedKeysets = {
      mint: { mintUrl: MINT_URL },
      keysets: [
        { id: KEYSET_A, unit: 'sat' },
        { id: '9mlfd5vCzgGl', unit: 'sat' },
      ],
    };
    mockAddMint.mockResolvedValueOnce(mixedKeysets);

    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={jest.fn()} />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-swipe' }).props.onConfirm();
    });

    // Only the valid keyset is attempted, and the mint still succeeds.
    expect(mockRestoreKeyset).toHaveBeenCalledTimes(1);
    expect(mockRestoreKeyset).toHaveBeenCalledWith(expect.anything(), {
      mintUrl: MINT_URL,
      keysetId: KEYSET_A,
      unit: 'sat',
    });
    const texts = renderer!.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);
    expect(texts).toContain('Recovery Complete');
  });

  it('refuses to start a second recovery while one is already running', async () => {
    // Hold the first run open so the second swipe lands mid-flight.
    let releaseFirst: () => void = () => {};
    mockRestoreKeyset.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (releaseFirst = () => resolve(undefined)))
    );

    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen gateMode onComplete={jest.fn()} />);
    });

    const start = renderer!.root.findByProps({ testID: 'recovery-swipe' }).props
      .onConfirm as () => Promise<void>;
    let first: Promise<void>;
    await act(async () => {
      first = start();
      await Promise.resolve();
    });

    mockAddMint.mockClear();
    // A second swipe — this is what happened on-device when the screen
    // remounted, and it ran a whole second recovery concurrently.
    await act(async () => {
      await start();
    });
    expect(mockAddMint).not.toHaveBeenCalled();

    await act(async () => {
      releaseFirst();
      await first!;
    });
  });
});

describe('SettingsRecoveryScreen AI leftovers', () => {
  const { useRoutstrStore } = jest.requireActual<
    typeof import('@/shared/stores/profile/routstrStore')
  >('@/shared/stores/profile/routstrStore');
  const before = useRoutstrStore.getState();
  afterEach(() => {
    useRoutstrStore.setState(before, true);
  });

  it('shows a note instead of an unhandled rejection when collecting fails', async () => {
    useRoutstrStore.setState({
      pendingPayments: {
        'payment-a': {
          encoded: 'cashuB-test',
          nodeBaseUrl: 'https://node.example',
          operationId: 'op-a',
          startedAt: 1,
        },
      },
    });
    mockReclaimRoutstrBalances.mockRejectedValueOnce(new Error('node exploded'));
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    const button = () => renderer!.root.findByProps({ testID: 'recovery-reclaim-ai' });
    await act(async () => {
      await expect(button().props.onPress()).resolves.toBeUndefined();
    });
    const texts = renderer!.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);
    expect(texts).toContain(
      "Couldn't check AI nodes. Your credentials are kept — try again later."
    );
    expect(button().props.disabled).toBe(false);
    await act(async () => renderer!.unmount());
  });
  const pendingRow = {
    'payment-a': {
      encoded: 'cashuB-test',
      nodeBaseUrl: 'https://node.example',
      operationId: 'op-a',
      startedAt: 1,
    },
  };
  const textsOf = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root
      .findAll((node) => node.type === ('MockText' as unknown))
      .map((node) => node.props.children);

  it('shows a settled pass on its own, outside the row with the action', async () => {
    useRoutstrStore.setState({ pendingPayments: pendingRow });
    mockReclaimRoutstrBalances.mockResolvedValueOnce({
      attempted: 1,
      reclaimed: 1,
      deferred: 0,
      unknownIssuer: 0,
      spentReplay: 0,
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-reclaim-ai' }).props.onPress();
    });
    expect(renderer!.root.findAllByProps({ testID: 'recovery-reclaim-ai' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ testID: 'recovery-reclaim-ai-done' }).props.children).toBe(
      'Collected leftover AI ecash into your wallet.'
    );
    await act(async () => renderer!.unmount());
  });

  it('offers Fix in place of Collect while the two saved copies of the credentials differ', async () => {
    useRoutstrStore.setState({ pendingPayments: pendingRow, credentialCopiesDisagree: true });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    expect(renderer!.root.findByProps({ testID: 'recovery-fix-ai' }).props).toMatchObject({
      text: 'Fix',
      disabled: false,
    });
    expect(renderer!.root.findAllByProps({ testID: 'recovery-reclaim-ai' })).toHaveLength(0);
    expect(textsOf(renderer!)).toEqual(
      expect.arrayContaining([
        'AI credentials need a fix',
        "This account's AI credentials are saved in two copies that don't match. Fix keeps everything from both.",
      ])
    );
    await act(async () => renderer!.unmount());
  });

  it('shows no Fix while the copies agree', async () => {
    useRoutstrStore.setState({ pendingPayments: pendingRow });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    expect(renderer!.root.findAllByProps({ testID: 'recovery-fix-ai' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ testID: 'recovery-reclaim-ai' })).toHaveLength(1);
    await act(async () => renderer!.unmount());
  });

  it('keeps the action beside a spent replay or an unknown node', async () => {
    useRoutstrStore.setState({ pendingPayments: pendingRow });
    mockReclaimRoutstrBalances.mockResolvedValueOnce({
      attempted: 2,
      reclaimed: 0,
      deferred: 2,
      unknownIssuer: 1,
      spentReplay: 1,
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<SettingsRecoveryScreen />);
    });
    await act(async () => {
      await renderer!.root.findByProps({ testID: 'recovery-reclaim-ai' }).props.onPress();
    });
    expect(textsOf(renderer!)).toContain(
      'Some records name no AI node to ask, so they are kept as they are. ' +
        'Some refunds were already spent at the mint. They are kept so nothing is lost.'
    );
    expect(renderer!.root.findAllByProps({ testID: 'recovery-reclaim-ai-done' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ testID: 'recovery-reclaim-ai' }).props.disabled).toBe(
      false
    );
    await act(async () => renderer!.unmount());
  });
});
