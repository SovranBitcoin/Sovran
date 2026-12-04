import { StrictMode } from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { AppState, BackHandler } from 'react-native';
import { err, ok } from 'neverthrow';
import { CtaScreen } from '@/shared/blocks/CtaScreen';
import { getLatestVersion } from '@/shared/lib/apiClient';
import { CtaHost } from '@/shared/blocks/CtaHost';
import { useCtaStore } from '@/shared/stores/global/ctaStore';
import { useLegacyEcashStore } from '@/shared/stores/global/legacyEcashStore';
import { useProfileStore } from '@/shared/stores/global/profileStore';
import { useWalletLifecycleStore } from '@/shared/stores/global/walletLifecycleStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import {
  ABANDONED_BACKUP_GRACE_MS,
  BACKUP_SNOOZE_MS,
  LATEST_VERSION_MAX_AGE_MS,
} from '@/shared/lib/cta/definitions';
type MockRoute = { name: string; state?: { routes: MockRoute[] } };
let mockNavigation: { key: string; routes: MockRoute[] } = {
  key: 'root',
  routes: [{ name: '(drawer)' }],
};
const mockPush = jest.fn();
const mockNavigate = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockPreventRemove = jest.fn();
const mockSetOptions = jest.fn();
const mockAddListener = jest.fn((_event: string, _listener: () => void) => jest.fn());
let mockFocused = true;
const mockScreenNavigation = {
  setOptions: mockSetOptions,
  addListener: mockAddListener,
  isFocused: () => mockFocused,
};

let mockBalance = 100;
/** What the wallet holds in units other than sat, in each unit's smallest part. */
let mockOtherUnits: Record<string, number> = {};
/** The one mint holding it all; a URL with `testnut` in it is a test mint. */
let mockMintUrl = 'https://mint.example';
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    navigate: (...args: unknown[]) => mockNavigate(...args),
    back: () => mockBack(),
    replace: (...args: unknown[]) => mockReplace(...args),
    canGoBack: () => true,
  },
  useNavigation: () => mockScreenNavigation,
  useRootNavigationState: () => mockNavigation,
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => {
  // The double-tap cooldown is session state with its own suite
  // (useGuardedRouter.test); these cases navigate back to the same routes, so
  // here navigation passes straight through to the mocked expo-router.
  const { router } = jest.requireMock('expo-router');
  const guardedRouter = { ...router, raw: router };
  return { guardedRouter, useGuardedRouter: () => guardedRouter };
});
jest.mock('expo-application', () => ({ nativeApplicationVersion: '1.0.0' }));
jest.mock('@cashu/coco-react', () => ({
  useBalanceContext: () => {
    const totalByUnit = Object.fromEntries(
      Object.entries({ sat: mockBalance, ...mockOtherUnits }).map(([unit, total]) => [
        unit,
        { total, unit },
      ])
    );
    return { balances: { totalByUnit, byMintAndUnit: { [mockMintUrl]: totalByUnit } } };
  },
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => (mintUrl: string) => mintUrl.includes('testnut'),
}));
jest.mock('@/shared/lib/qrButtonAnchor', () => ({ useBootMorphCompleted: () => true }));
jest.mock('@/runtime/connectivity', () => ({
  useOfflineStatus: () => ({ isOffline: false }),
}));
jest.mock('@/shared/lib/apiClient', () => ({ getLatestVersion: jest.fn() }));
jest.mock('expo-router/react-navigation', () => ({
  usePreventRemove: (blocked: boolean) => mockPreventRemove(blocked),
}));
jest.mock('@/shared/stores/runtime/mockDataStore', () => ({ purgeLegacyMockData: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
}));
jest.mock('@/shared/ui/composed/SheetGrabber', () => ({ SheetGrabber: 'Grabber' }));
jest.mock('@/assets/icons', () => 'Icon');
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => (
    <>
      {children}
      {footer}
    </>
  ),
}));
jest.mock('@/shared/ui/composed/ScreenScrollView', () => ({ ScreenScrollView: 'ScrollView' }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({ BottomButtons: 'Footer' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'View' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'Button' }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: 'Pressable' }));
jest.mock('@/shared/ui/primitives/SelectableCheck', () => ({ SelectableCheck: 'Check' }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'foreground' }));
jest.mock('@/shared/lib/url', () => ({
  ...jest.requireActual('@/shared/lib/url'),
  openExternalUrl: jest.fn(),
}));
function HostWithScreen({
  id,
}: {
  id?: 'update-required' | 'backup-recovery-phrase' | 'claim-old-ecash';
}) {
  return (
    <>
      <CtaHost />
      {id && <CtaScreen id={id} />}
    </>
  );
}
beforeEach(async () => {
  jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  jest.clearAllMocks();
  jest.mocked(getLatestVersion).mockResolvedValue(err(new Error('offline')));
  mockBack.mockImplementation(() => {
    expect(mockPreventRemove).toHaveBeenLastCalledWith(false);
  });
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  await useCtaStore.persist.rehydrate();
  await useSettingsStore.persist.rehydrate();
  await useWalletLifecycleStore.persist.rehydrate();
  useCtaStore.setState({
    activeId: null,
    previewOverride: null,
    dismissed: {},
    closingId: null,
    backupStartedAt: null,
  });
  useSettingsStore.setState({ lastKnownAppVersion: null, mockMode: false });
  useWalletLifecycleStore.setState({
    seedCreatedAt: Date.now(),
    restoreStatus: 'complete',
    recoveryPhraseVerifiedAt: null,
    recoveryPhraseVerifiedRevision: null,
  });
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  mockFocused = true;
  useLegacyEcashStore.setState(useLegacyEcashStore.getInitialState(), true);
  useProfileStore.setState({ activeAccountIndex: 0 });
  mockPush.mockClear();
  mockNavigate.mockClear();
  mockBalance = 100;
  mockOtherUnits = {};
  mockMintUrl = 'https://mint.example';
});
afterEach(() => {
  jest.restoreAllMocks();
});
it('reserves one modal and re-evaluates on close with a version received while covered', async () => {
  const view = render(<HostWithScreen />);
  expect(mockPush).toHaveBeenCalledTimes(1);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  view.rerender(<HostWithScreen />);
  await act(async () =>
    useSettingsStore.getState().setLastKnownAppVersion({ version: '2.0.0', fetchedAt: Date.now() })
  );
  expect(mockPush).toHaveBeenCalledTimes(1);
  await act(async () => {
    useCtaStore.getState().dismiss('backup-recovery-phrase', false);
  });
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  view.rerender(<HostWithScreen />);
  expect(mockPush).toHaveBeenLastCalledWith({
    pathname: '/cta',
    params: { id: 'update-required' },
  });
  expect(mockPush).toHaveBeenCalledTimes(2);
  expect(useCtaStore.getState().dismissed['backup-recovery-phrase:snooze']).toBeDefined();
});
it('presents no prompt while a backup page is open, with or without its prompt beneath', () => {
  // Settings opens the backup with no prompt beneath it, and Expo Router wraps
  // the app stack inside `__root.state.routes`.
  for (const routes of [
    [{ name: '(drawer)' }, { name: '(settings-flow)' }, { name: 'backup-intro' }],
    [{ name: '(drawer)' }, { name: 'cta' }, { name: 'backup-intro' }, { name: 'backup-verify' }],
    [
      {
        name: '__root',
        state: {
          routes: [{ name: '(drawer)' }, { name: '(settings-flow)' }, { name: 'backup-intro' }],
        },
      },
    ],
  ]) {
    mockNavigation = { key: 'root', routes };
    const view = render(<HostWithScreen />);
    expect(mockPush).not.toHaveBeenCalled();
    view.unmount();
  }
});
it('re-evaluates an expired snooze on foreground', async () => {
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  useCtaStore.setState({
    dismissed: { 'backup-recovery-phrase:snooze': { revision: 2, at: now } },
  });
  const listener = jest.spyOn(AppState, 'addEventListener');
  const view = render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  clock.mockReturnValue(now + BACKUP_SNOOZE_MS);
  await act(async () => listener.mock.calls.at(-1)![1]('active'));
  expect(mockPush).toHaveBeenCalledTimes(1);
  view.unmount();
});
it('does nothing during pending/failed RestoreGate and evaluates once ready', async () => {
  useWalletLifecycleStore.setState({ restoreStatus: 'pending' });
  render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () => useWalletLifecycleStore.setState({ restoreStatus: 'failed' }));
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () => useWalletLifecycleStore.setState({ restoreStatus: 'complete' }));
  expect(mockPush).toHaveBeenCalledTimes(1);
});
it.each([
  ['unknown', 1],
  ['not-needed', 1],
  ['pending', 0],
  ['in-progress', 1],
  ['complete', 1],
  ['failed', 0],
] as const)('with a saved %s restore status, opens %s prompt', (restoreStatus, prompts) => {
  useWalletLifecycleStore.setState({ restoreStatus });
  render(<HostWithScreen />);
  expect(mockPush).toHaveBeenCalledTimes(prompts);
});
it('reacts to balance and verification changes without showing in Mock Mode', async () => {
  mockBalance = 0;
  const view = render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () => useSettingsStore.setState({ mockMode: true }));
  mockBalance = 100;
  view.rerender(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () => useWalletLifecycleStore.getState().markRecoveryPhraseVerified());
  await act(async () => useSettingsStore.setState({ mockMode: false }));
  expect(mockPush).not.toHaveBeenCalled();
});
it('asks a new wallet holding only dollars to back up, and says it holds money', () => {
  mockBalance = 0;
  mockOtherUnits = { usd: 500 };
  const view = render(<HostWithScreen id="backup-recovery-phrase" />);
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/cta',
    params: { id: 'backup-recovery-phrase' },
  });
  expect(view.getByText(/You have money here now/)).toBeTruthy();
});
it('does not ask a new wallet whose only ecash is at a test mint', () => {
  mockMintUrl = 'https://testnut.example';
  mockOtherUnits = { usd: 500 };
  render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
});
it('does not ask a new wallet that is empty in every unit', () => {
  mockBalance = 0;
  mockOtherUnits = { usd: 0, eur: 0 };
  render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
});
it('allows preview, close and reopening a dismissed CTA', async () => {
  useCtaStore.getState().dismiss('backup-recovery-phrase', true);
  const view = render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () => useCtaStore.getState().preview('backup-recovery-phrase'));
  expect(mockPush).toHaveBeenCalledTimes(1);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  view.rerender(<HostWithScreen />);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  view.rerender(<HostWithScreen />);
  expect(useCtaStore.getState().previewOverride).toBeNull();
  expect(mockPush).toHaveBeenCalledTimes(1);
  await act(async () => useCtaStore.getState().preview('backup-recovery-phrase'));
  expect(mockPush).toHaveBeenCalledTimes(2);
});

it('re-previewing the same CTA re-opens it even when the previous close was never observed', async () => {
  mockBalance = 0;
  render(<HostWithScreen />);
  await act(async () => useCtaStore.getState().preview('update-required'));
  expect(mockPush).toHaveBeenCalledTimes(1);
  // The route closed without CtaHost observing a navigation change (stranded activeId).
  await act(async () => useCtaStore.getState().preview('update-required'));
  expect(mockPush).toHaveBeenCalledTimes(2);
  expect(useCtaStore.getState().activeId).toBe('update-required');
});

it('does not push twice when mount effects replay in Strict Mode', () => {
  render(
    <StrictMode>
      <HostWithScreen />
    </StrictMode>
  );
  expect(mockPush).toHaveBeenCalledTimes(1);
});

it('forces a fresh check and closes the optional route when the corrected version arrives', async () => {
  mockBalance = 0;
  useSettingsStore.setState({ lastKnownAppVersion: { version: '2.0.0', fetchedAt: Date.now() } });
  let finish!: (value: Awaited<ReturnType<typeof getLatestVersion>>) => void;
  jest.mocked(getLatestVersion).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const view = render(<HostWithScreen />);
  expect(getLatestVersion).toHaveBeenCalledTimes(1);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  view.rerender(<HostWithScreen id="update-required" />);
  expect(mockPreventRemove).toHaveBeenLastCalledWith(false);
  await act(async () => finish(ok({ version: '1.0.0' })));
  expect(mockPreventRemove).toHaveBeenLastCalledWith(false);
  expect(mockBack).toHaveBeenCalledTimes(1);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  view.rerender(<HostWithScreen />);
  expect(useCtaStore.getState().activeId).toBeNull();
  expect(mockPush).toHaveBeenCalledTimes(1);
});

it.each(['confirmed', 'unavailable'])(
  'keeps a fresh optional update prompt visible when the network is %s',
  async (result) => {
    useSettingsStore.setState({ lastKnownAppVersion: { version: '2.0.0', fetchedAt: Date.now() } });
    jest
      .mocked(getLatestVersion)
      .mockResolvedValue(
        result === 'confirmed' ? ok({ version: '2.0.0' }) : err(new Error('offline'))
      );
    const view = render(<HostWithScreen />);
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
    view.rerender(<HostWithScreen id="update-required" />);
    await act(async () => {});
    expect(getLatestVersion).toHaveBeenCalledTimes(1);
    expect(mockPreventRemove).toHaveBeenLastCalledWith(false);
    expect(mockBack).not.toHaveBeenCalled();
  }
);

it.each(['primary', 'secondary'])(
  'backup %s preserves its dismissal policy through route removal and foreground',
  async (action) => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const view = render(<HostWithScreen />);
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
    view.rerender(<HostWithScreen id="backup-recovery-phrase" />);
    fireEvent.press(view.UNSAFE_getByProps({ testID: `cta-${action}` }));
    await act(async () => {});
    act(() => mockAddListener.mock.calls.at(-1)![1]());
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
    view.rerender(<HostWithScreen />);
    if (action === 'primary') {
      expect(useCtaStore.getState().dismissed).toEqual({});
      expect(useWalletLifecycleStore.getState().recoveryPhraseVerifiedAt).toBeNull();
      // The intro opens inside the prompt flow; the host never pushes it.
      expect(mockNavigate).toHaveBeenCalledWith('/backup-intro');
    } else {
      expect(useCtaStore.getState().dismissed['backup-recovery-phrase:snooze']).toEqual({
        at: now,
        revision: 2,
      });
    }
    // The cta push only: the backup flow opens with navigate.
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(action === 'primary' ? 1 : 0);
    const foreground = jest.mocked(AppState.addEventListener).mock.calls.at(-1)![1];
    clock.mockReturnValue(now + ABANDONED_BACKUP_GRACE_MS - 1);
    await act(async () => foreground('active'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + ABANDONED_BACKUP_GRACE_MS);
    await act(async () => foreground('active'));
    expect(mockPush).toHaveBeenCalledTimes(action === 'primary' ? 2 : 1);
  }
);

it('closes an offline update prompt when its cache becomes stale on foreground', async () => {
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  useSettingsStore.setState({ lastKnownAppVersion: { version: '2.0.0', fetchedAt: now } });
  const view = render(<HostWithScreen />);
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  view.rerender(<HostWithScreen id="update-required" />);
  await act(async () => {});
  const foreground = jest.mocked(AppState.addEventListener).mock.calls[1][1];
  clock.mockReturnValue(now + LATEST_VERSION_MAX_AGE_MS + 1);
  await act(async () => foreground('active'));
  expect(mockPreventRemove).toHaveBeenLastCalledWith(false);
  expect(mockBack).toHaveBeenCalledTimes(1);
});

it('hands off a directly opened CTA route even without a reserved active ID', async () => {
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  const view = render(<HostWithScreen id="backup-recovery-phrase" />);
  expect(useCtaStore.getState().activeId).toBeNull();
  fireEvent.press(view.UNSAFE_getByProps({ testID: 'cta-primary' }));
  await act(async () => {});
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  view.rerender(<HostWithScreen />);
  expect(mockNavigate).toHaveBeenCalledWith('/backup-intro');
});
it('holds an optional update prompt while the prompt flow is open and shows it once it closes', async () => {
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
  const view = render(<HostWithScreen />);
  expect(mockPush).not.toHaveBeenCalled();
  await act(async () =>
    useSettingsStore.getState().setLastKnownAppVersion({ version: '2.0.0', fetchedAt: Date.now() })
  );
  // One modal stack hosts prompts and backup: nothing stacks on top of it.
  expect(mockPush).not.toHaveBeenCalled();
  mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
  view.rerender(<HostWithScreen />);
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/cta',
    params: { id: 'update-required' },
  });
});

describe('ecash from before 0.0.45 at a mint the wallet does not trust', () => {
  const MINT = 'https://mint.example.com';
  const GROUP = `0|009a1f293253e41e|${MINT}`;
  const awaitingTrust = {
    mintUrl: MINT,
    keysetId: '009a1f293253e41e',
    profileIndex: 0,
    accountIndex: 0,
    unit: 'sat',
    status: 'awaiting-trust' as const,
    claimed: 0,
    spent: 0,
    inWallet: 0,
    failed: 0,
    awaiting: 1234,
    firstAccountComparison: 'compared' as const,
    done: [],
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    claiming: null,
    updatedAt: 0,
  };
  const CTA_ROUTE = { pathname: '/cta', params: { id: 'claim-old-ecash' } };
  const open = () => {
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }, { name: 'cta' }] };
    return render(<HostWithScreen id="claim-old-ecash" />);
  };
  const text = (view: ReturnType<typeof render>) =>
    view.UNSAFE_getAllByType('Text' as never).map((node) => node.props.children);
  beforeEach(() => useLegacyEcashStore.getState().writeGroup(GROUP, awaitingTrust));

  it('asks ahead of the backup reminder, and not for another account', () => {
    render(<HostWithScreen />);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith(CTA_ROUTE);
  });

  it('does not ask an account the ecash is not claimed into', () => {
    useProfileStore.setState({ activeAccountIndex: 1 });
    render(<HostWithScreen />);
    expect(mockPush).not.toHaveBeenCalledWith(CTA_ROUTE);
  });

  it('names the mint and the amount, and opens the mint page where it is trusted', () => {
    const view = open();
    expect(text(view)).toContain(
      'Trust mint.example.com to claim 1,234 sats. An earlier version of Sovran received it from this mint, and the mint may keep a small fee. If you decline, it stays on this phone and you can claim it later by adding the mint.'
    );
    fireEvent.press(view.UNSAFE_getByProps({ testID: 'cta-primary' }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/(mint-flow)/info',
      params: { mintInfoEntry: JSON.stringify({ mintUrl: MINT }) },
    });
    expect(useLegacyEcashStore.getState().groups[GROUP].status).toBe('awaiting-trust');
    expect(useCtaStore.getState().dismissed).toEqual({});
  });

  it('records a refusal for that mint and does not ask again', async () => {
    const view = open();
    fireEvent.press(view.UNSAFE_getByProps({ testID: 'cta-decline' }));
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(useLegacyEcashStore.getState().groups[GROUP].status).toBe('left-unclaimed');
    expect(useCtaStore.getState().dismissed).toEqual({});

    mockPush.mockClear();
    mockNavigate.mockClear();
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
    view.rerender(<HostWithScreen />);
    await act(async () => {});
    expect(mockPush).not.toHaveBeenCalledWith(CTA_ROUTE);
  });

  it('only postpones on Not now, and asks again a day later', async () => {
    const view = open();
    fireEvent.press(view.UNSAFE_getByProps({ testID: 'cta-secondary' }));
    expect(useLegacyEcashStore.getState().groups[GROUP].status).toBe('awaiting-trust');
    const snoozedAt = useCtaStore.getState().dismissed['claim-old-ecash:snooze'].at;

    mockPush.mockClear();
    mockNavigate.mockClear();
    mockNavigation = { key: 'root', routes: [{ name: '(drawer)' }] };
    view.rerender(<HostWithScreen />);
    await act(async () => {});
    expect(mockPush).not.toHaveBeenCalledWith(CTA_ROUTE);

    // A later launch: what is on screen is not kept, the snooze is.
    jest.spyOn(Date, 'now').mockReturnValue(snoozedAt + 24 * 60 * 60 * 1000);
    view.unmount();
    useCtaStore.setState({ activeId: null, closingId: null });
    mockPush.mockClear();
    mockNavigate.mockClear();
    render(<HostWithScreen />);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith(CTA_ROUTE);
  });

  it('closes itself, without a snooze, once the mint is trusted and it is back on top', async () => {
    mockFocused = false;
    const view = open();
    await act(async () =>
      useLegacyEcashStore.getState().writeGroup(GROUP, { ...awaitingTrust, status: 'open' })
    );
    // The mint page is still on top: going back now would close that instead.
    expect(mockBack).not.toHaveBeenCalled();

    const onFocus = mockAddListener.mock.calls.find(([event]) => event === 'focus')![1];
    act(() => onFocus());
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(useCtaStore.getState().dismissed).toEqual({});
    view.unmount();
  });
});
