/**
 * The rebalance plan screen's check that every destination mint can be minted
 * to. A check that could not be made is not the same as a mint that lacks
 * support: the screen says so and lets the person try again.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { MintRebalancePlanScreen } from '@/features/mint/screens/MintRebalancePlanScreen';

function mockHost(name: string) {
  const R = jest.requireActual<typeof import('react')>('react');
  return (props: Record<string, unknown>) =>
    R.createElement(name, props, props.children as React.ReactNode);
}

const SOURCE = 'https://source.example';
const DESTINATION = 'https://destination.example';
const mockInfo = { name: 'Mint', nuts: { 9: { supported: true }, 20: { supported: true } } };
const mockTrustedMints = [
  { mintUrl: SOURCE, mintInfo: mockInfo },
  { mintUrl: DESTINATION, mintInfo: mockInfo },
];
const mockPlan = {
  steps: [{ id: 'step-1', fromMintUrl: SOURCE, toMintUrl: DESTINATION, amount: 100 }],
  totalAmount: 100,
  currentBalances: { [SOURCE]: 1000, [DESTINATION]: 0 },
  targetBalances: { [SOURCE]: 900, [DESTINATION]: 100 },
};
const mockSettings = {
  middlemanRouting: {
    maxHops: 2,
    maxFee: 5,
    minSuccessRate: 0.9,
    requireLastOk: true,
    trustMode: 'trusted_only',
  },
  minTransferThreshold: 5,
};
const mockKeysetUnits = { [SOURCE]: ['sat'], [DESTINATION]: ['sat'] };
const mockBalances = { balances: { byMintAndUnit: {} } };
const mockMints = { trustedMints: mockTrustedMints };
const mockIsTestnut = () => false;
const mockGetMintInfo = jest.fn();
const mockCheckCapability = jest.fn();
const mockManager = { mint: { checkPaymentMethodCapability: mockCheckCapability } };
const mockMintManagement = { getMintInfo: (mintUrl: string) => mockGetMintInfo(mintUrl) };
const mockHandlers = {
  handleStart: jest.fn(),
  handleRetry: jest.fn(),
  handleSkip: jest.fn(),
  handleRetryFailed: jest.fn(),
  handleRouteThrough: jest.fn(),
  handleCancelRun: jest.fn(),
};

jest.mock('expo-router', () => ({ Stack: { Screen: () => null } }));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: mockHost('AnimatedView') },
  LinearTransition: { duration: () => undefined },
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: { navigate: jest.fn(), dismissTo: jest.fn() },
}));
jest.mock('@/shared/lib/color', () => ({ withAlpha: (c: string) => c }));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) =>
    typeof tokens === 'string' ? tokens : tokens.map((token) => token),
}));
jest.mock('@/shared/lib/nav/useRouteParams', () => ({ useRouteParams: () => ({ unit: 'sat' }) }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: mockHost('Button') }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: mockHost('Pressable') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: mockHost('HStack') }));
jest.mock('@/shared/ui/primitives/View/VStack', () => ({ VStack: mockHost('VStack') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('@/shared/ui/primitives/SquircleView', () => ({ SquircleView: mockHost('Squircle') }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({ BottomButtons: mockHost('Bottom') }));
jest.mock('@/shared/ui/composed/ButtonHandler', () => ({ ButtonHandler: mockHost('Buttons') }));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({ AmountFormatter: mockHost('Amount') }));
jest.mock('@/shared/ui/composed/BlurCardFrame', () => ({ BlurCardFrame: mockHost('Blur') }));
jest.mock('@/shared/ui/composed/Screen', () => {
  const R = jest.requireActual<typeof import('react')>('react');
  return {
    Screen: (props: { children: React.ReactNode; footer?: React.ReactNode }) =>
      R.createElement('Screen', null, props.children, props.footer),
  };
});
jest.mock('@/shared/blocks/status', () => ({ LoadingIndicator: mockHost('LoadingIndicator') }));
jest.mock('@cashu/coco-react', () => ({
  useMints: () => mockMints,
  useBalanceContext: () => mockBalances,
  useManager: () => mockManager,
}));
jest.mock('@/features/mint/hooks/useMintManagement', () => ({
  useMintManagement: () => mockMintManagement,
}));
jest.mock('@/features/wallet/hooks/useMintKeysetUnits', () => ({
  useMintKeysetUnits: () => mockKeysetUnits,
}));
jest.mock('@/shared/stores/global/mintTestnutStore', () => ({
  useIsTestnutMint: () => mockIsTestnut,
}));
jest.mock('@/shared/stores/profile/mintDistributionStore', () => ({
  EMPTY_DISTRIBUTION: {},
  useMintDistributionStore: () => ({}),
}));
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (select: (state: typeof mockSettings) => unknown) => select(mockSettings),
}));
jest.mock('@/features/mint/components/rebalance', () => ({
  RebalanceStepRow: mockHost('StepRow'),
  RebalanceChainCard: mockHost('ChainCard'),
  groupStepsForDisplay: (steps: { id: string }[]) =>
    steps.map((step) => ({ id: step.id, items: [step] })),
  computeRebalancePlan: () => mockPlan,
  isAlreadyBalanced: () => false,
}));
jest.mock('@/features/mint/hooks/useMintRebalanceOrchestrator', () => ({
  useMintRebalanceOrchestrator: ({ computedPlan }: { computedPlan: typeof mockPlan }) => ({
    plan: computedPlan,
    runPlan: null,
    stepStates: {},
    runStatus: 'idle',
    swapGroupId: null,
    ...mockHandlers,
  }),
}));
jest.mock('@/shared/lib/logger', () => {
  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const named: Record<string, unknown> = {
    useLifecycleLogger: () => {},
    mintUrlLogFields: () => ({}),
    redactError: (error: unknown) => error,
  };
  // Every scoped logger is the same quiet one.
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

const SUPPORTED = { supported: true, disabled: false };
const CHECK_FAILED = 'Couldn’t check a destination mint right now.';
const UNSUPPORTED = 'A destination mint does not support Lightning minting with NUT-09 and NUT-20.';

async function open() {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<MintRebalancePlanScreen />);
  });
  const texts = () =>
    renderer.root
      .findAllByType('Text' as never)
      .map((node) => node.props.children)
      .filter((children): children is string => typeof children === 'string');
  const retry = () =>
    renderer.root
      .findAllByType('Button' as never)
      .find((node) => node.props.testID === 'rebalance-check-retry');
  const start = () =>
    (renderer.root.findByType('Buttons' as never).props.buttons as { testID: string }[]).find(
      (button) => button.testID === 'rebalance-start'
    ) as { testID: string; disabled?: boolean } | undefined;
  return { texts, retry, start, unmount: () => act(() => renderer.unmount()) };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetMintInfo.mockResolvedValue(mockInfo);
  mockCheckCapability.mockResolvedValue(SUPPORTED);
});

test('a destination that supports minting lets the rebalance start', async () => {
  const screen = await open();

  expect(screen.start()?.disabled).toBe(false);
  expect(screen.texts()).not.toContain(CHECK_FAILED);
  expect(screen.texts()).not.toContain(UNSUPPORTED);
  screen.unmount();
});

test('says the check failed, not that the mint lacks support, and checks again on Try again', async () => {
  mockCheckCapability.mockImplementation(async ({ mintUrl }: { mintUrl: string }) => {
    if (mintUrl === DESTINATION) throw new Error('network request failed');
    return SUPPORTED;
  });
  const screen = await open();

  expect(screen.texts()).toContain(CHECK_FAILED);
  expect(screen.texts()).not.toContain(UNSUPPORTED);
  expect(screen.retry()?.props.text).toBe('Try again');
  expect(screen.start()?.disabled).toBe(true);

  // The mint answers this time.
  mockCheckCapability.mockResolvedValue(SUPPORTED);
  await act(async () => screen.retry()?.props.onPress());

  expect(mockCheckCapability).toHaveBeenCalledTimes(4);
  expect(screen.texts()).not.toContain(CHECK_FAILED);
  expect(screen.retry()).toBeUndefined();
  expect(screen.start()?.disabled).toBe(false);
  screen.unmount();
});

test('says the check failed when the mint’s info cannot be read at all', async () => {
  mockGetMintInfo.mockRejectedValue(new Error('offline'));
  mockMints.trustedMints = [
    { mintUrl: SOURCE, mintInfo: mockInfo },
    { mintUrl: DESTINATION, mintInfo: undefined as never },
  ];
  const screen = await open();
  mockMints.trustedMints = mockTrustedMints;

  expect(screen.texts()).toContain(CHECK_FAILED);
  expect(screen.texts()).not.toContain(UNSUPPORTED);
  expect(screen.retry()).toBeDefined();
  screen.unmount();
});

test.each([
  ['the mint answers that it does not', { supported: false, disabled: false }],
  ['the mint has minting disabled', { supported: true, disabled: true }],
])('says the mint lacks support, with nothing to try again, when %s', async (_name, answer) => {
  mockCheckCapability.mockImplementation(async ({ mintUrl }: { mintUrl: string }) =>
    mintUrl === DESTINATION ? answer : SUPPORTED
  );
  const screen = await open();

  expect(screen.texts()).toContain(UNSUPPORTED);
  expect(screen.retry()).toBeUndefined();
  expect(screen.start()?.disabled).toBe(true);
  screen.unmount();
});

test('offers Try again for a check that failed beside a destination that lacks support', async () => {
  const OFFLINE = 'https://offline.example';
  mockMints.trustedMints = [...mockTrustedMints, { mintUrl: OFFLINE, mintInfo: mockInfo }];
  const oneDestination = mockPlan.steps;
  mockPlan.steps = [
    ...oneDestination,
    { id: 'step-2', fromMintUrl: SOURCE, toMintUrl: OFFLINE, amount: 100 },
  ];
  let offline = true;
  mockCheckCapability.mockImplementation(async ({ mintUrl }: { mintUrl: string }) => {
    if (mintUrl === DESTINATION) return { supported: false, disabled: false };
    if (mintUrl === OFFLINE && offline) throw new Error('network request failed');
    return SUPPORTED;
  });
  const screen = await open();

  // Both are said: the plan is blocked by one mint, and another was never asked.
  expect(screen.texts()).toContain(UNSUPPORTED);
  expect(screen.texts()).toContain(CHECK_FAILED);
  expect(screen.retry()?.props.text).toBe('Try again');
  expect(screen.start()?.disabled).toBe(true);

  offline = false;
  await act(async () => screen.retry()?.props.onPress());

  expect(screen.texts()).toContain(UNSUPPORTED);
  expect(screen.texts()).not.toContain(CHECK_FAILED);
  expect(screen.retry()).toBeUndefined();
  expect(screen.start()?.disabled).toBe(true);
  screen.unmount();
  mockMints.trustedMints = mockTrustedMints;
  mockPlan.steps = oneDestination;
});

test('says it is checking while the answer is awaited', async () => {
  mockCheckCapability.mockReturnValue(new Promise(() => {}));
  const screen = await open();

  expect(screen.texts()).toContain('Checking destination mint support…');
  expect(screen.retry()).toBeUndefined();
  screen.unmount();
});
