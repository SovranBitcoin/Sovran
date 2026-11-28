import { createElement } from 'react';
import { AppState } from 'react-native';
import { Redirect } from 'expo-router';
import TestRenderer, { act } from 'react-test-renderer';
import { BackupFlowProvider, useBackupSession } from '@/features/backup/BackupFlowProvider';
import { BackupIntroScreen } from '@/features/backup/screens/BackupIntroScreen';
import { BackupWordsScreen } from '@/features/backup/screens/BackupWordsScreen';
import { BackupVerifyScreen } from '@/features/backup/screens/BackupVerifyScreen';
import { BackupDoneScreen } from '@/features/backup/screens/BackupDoneScreen';
import { buildVerifyPlan } from '@/features/backup/lib/verifyPlan';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mockPhrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
let mockMode = false;
let mockValue: string | null = mockPhrase;
let mockFocused = true;
const mockMark = jest.fn();
const mockDismiss = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockLog = jest.fn();
const mockMnemonic = jest.fn();
const mockDispatch = jest.fn();
type MockNavRoute = { name: string; state?: { routes: MockNavRoute[] } };
// The root stack: the journey's pages over the prompt that opened them.
const JOURNEY: MockNavRoute[] = [{ name: '(drawer)' }, { name: 'cta' }, { name: 'backup-intro' }];
let mockRootRoutes: MockNavRoute[] = JOURNEY;
const mockNavigation = {
  getState: () => ({ routes: mockRootRoutes }),
  dispatch: (...args: unknown[]) => mockDispatch(...args),
};
jest.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useNavigation: () => mockNavigation,
  useRootNavigationState: () => ({ routes: mockRootRoutes }),
}));
jest.mock('expo-router/react-navigation', () => ({
  useIsFocused: () => mockFocused,
  StackActions: { pop: (count: number) => ({ type: 'POP', payload: { count } }) },
}));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({
  guardedRouter: {
    push: (...args: unknown[]) => mockPush(...args),
    replace: (...args: unknown[]) => mockReplace(...args),
    back: () => mockBack(),
    dismiss: () => mockDismiss(),
  },
}));
jest.mock('@/shared/lib/nostr/secureStorage', () => ({
  useMnemonic: (autoLoad: boolean) => {
    mockMnemonic(autoLoad);
    return { value: autoLoad ? mockValue : null, loading: false };
  },
}));
/** What a backup page sees of the session, without asking for the words. */
function SessionProbe() {
  const { words, progress } = useBackupSession();
  return createElement('probe', {
    testID: 'probe',
    words: words.length,
    position: progress.position,
  });
}
jest.mock('@/shared/stores/global/settingsStore', () => ({
  useSettingsStore: (selector: (s: { mockMode: boolean }) => unknown) => selector({ mockMode }),
}));
jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: { getState: () => ({ markRecoveryPhraseVerified: mockMark }) },
}));
jest.mock('@/shared/stores/global/ctaStore', () => ({
  useCtaStore: { getState: () => ({ startBackup: jest.fn(), dismiss: mockDismiss }) },
}));
jest.mock('@/shared/lib/logger', () => ({
  log: { info: (...args: unknown[]) => mockLog(...args) },
}));
const mockHaptic = jest.fn();
jest.mock('expo-haptics', () => ({
  notificationAsync: jest.fn(async (type: string) => mockHaptic(`notification:${type}`)),
  impactAsync: jest.fn(async (style: string) => mockHaptic(`impact:${style}`)),
  selectionAsync: jest.fn(async () => mockHaptic('selection')),
  NotificationFeedbackType: { Error: 'error', Success: 'success', Warning: 'warning' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));
jest.mock('react-native-reanimated', () => jest.requireActual('react-native-reanimated/mock'));
jest.mock('@/assets/icons', () => 'Icon');
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'success-foreground' }));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => (
    <>
      {children}
      {footer}
    </>
  ),
}));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({ BottomButtons: 'Footer' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'View' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'Button' }));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: 'Surface' }));
let view: TestRenderer.ReactTestRenderer;
let current: React.ReactNode;
function show(screen: React.ReactNode) {
  current = screen;
  act(() => {
    if (view) view.update(<BackupFlowProvider>{screen}</BackupFlowProvider>);
    else view = TestRenderer.create(<BackupFlowProvider>{screen}</BackupFlowProvider>);
  });
}
function press(id: string) {
  act(() => {
    view.root.findByProps({ testID: id }).props.onPress();
  });
}
function answer(index: number) {
  press(`backup-choice-${index}`);
  act(() => jest.advanceTimersByTime(250));
}
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Date, 'now').mockReturnValue(123);
  mockMode = false;
  mockValue = mockPhrase;
  mockFocused = true;
  mockRootRoutes = JOURNEY;
  jest.clearAllMocks();
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
});
afterEach(() => {
  act(() => view?.unmount());
  view = undefined!;
  jest.useRealTimers();
  jest.restoreAllMocks();
});
it('reveals twelve rows without marking verification; hides words and choices when unfocused', () => {
  show(<BackupWordsScreen />);
  for (let i = 1; i <= 12; i++)
    expect(view.root.findByProps({ testID: `backup-word-${i}` })).toBeTruthy();
  expect(mockMark).not.toHaveBeenCalled();
  mockFocused = false;
  show(<BackupWordsScreen />);
  expect(view.root.findAllByProps({ testID: 'backup-word-1' })).toHaveLength(0);
  show(<BackupVerifyScreen />);
  expect(view.root.findAllByProps({ testID: 'backup-choice-0' })).toHaveLength(0);
});
it('retries one word, preserves progress on reveal, blocks double taps and certifies only all twelve', () => {
  const plan = buildVerifyPlan(mockPhrase.split(' '), 123);
  show(<BackupVerifyScreen />);
  answer(plan[0].answerIndex);
  const wrong = (plan[1].answerIndex + 1) % 3;
  answer(wrong);
  answer(wrong);
  expect(view.root.findByProps({ testID: 'backup-verify-progress' }).props.accessibilityLabel).toBe(
    '2 of 12'
  );
  press('backup-show-again');
  expect(mockBack).toHaveBeenCalled();
  show(<BackupWordsScreen />);
  show(<BackupVerifyScreen />);
  expect(view.root.findByProps({ testID: 'backup-verify-progress' }).props.accessibilityLabel).toBe(
    '2 of 12'
  );
  press(`backup-choice-${plan[1].answerIndex}`);
  press(`backup-choice-${plan[1].answerIndex}`);
  act(() => jest.advanceTimersByTime(250));
  expect(view.root.findByProps({ testID: 'backup-verify-progress' }).props.accessibilityLabel).toBe(
    '3 of 12'
  );
  for (const question of plan.slice(2)) answer(question.answerIndex);
  expect(mockReplace).toHaveBeenCalledWith('/backup-done');
  expect(mockMark).not.toHaveBeenCalled();
  show(<BackupDoneScreen />);
  expect(mockMark).toHaveBeenCalledTimes(1);
  show(<BackupDoneScreen />);
  expect(mockMark).toHaveBeenCalledTimes(1);
  // Done closes the journey and the prompt beneath it.
  press('backup-done-button');
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP', payload: { count: 2 } });
  expect(
    mockLog.mock.calls.every(
      ([event, fields]) =>
        /^backup\.flow\./.test(event) && (!fields || Object.keys(fields).join() === 'position')
    )
  ).toBe(true);
});
it('cannot certify from a direct done route or missing mnemonic', () => {
  show(<BackupDoneScreen />);
  expect(mockMark).not.toHaveBeenCalled();
  expect(view.root.findAllByType(Redirect)).toHaveLength(1);
  mockValue = null;
  show(<BackupWordsScreen />);
  expect(view.root.findByProps({ testID: 'backup-written' }).props.disabled).toBe(true);
});
it('cancels pending advancement when the verify screen loses focus', () => {
  show(<BackupVerifyScreen />);
  press(`backup-choice-${buildVerifyPlan(mockPhrase.split(' '), 123)[0].answerIndex}`);
  mockFocused = false;
  show(current);
  act(() => jest.advanceTimersByTime(250));
  mockFocused = true;
  show(current);
  expect(view.root.findByProps({ testID: 'backup-verify-progress' }).props.accessibilityLabel).toBe(
    '1 of 12'
  );
});
it('practices in Mock Mode without reading or certifying the real mnemonic, and resets on mode change', () => {
  mockMode = true;
  show(<BackupVerifyScreen />);
  for (const entry of buildVerifyPlan(mockPhrase.split(' '), 0)) answer(entry.answerIndex);
  show(<BackupDoneScreen />);
  expect(mockMark).not.toHaveBeenCalled();
  expect(mockMnemonic).not.toHaveBeenCalled();
  mockMode = false;
  show(<BackupDoneScreen />);
  expect(view.root.findAllByType(Redirect)).toHaveLength(1);
  expect(mockMark).not.toHaveBeenCalled();
});
it('Not now snoozes the reminder and closes the intro', () => {
  show(<BackupIntroScreen />);
  press('backup-not-now');
  expect(mockDismiss).toHaveBeenCalledWith('backup-recovery-phrase', false);
  expect(mockMark).not.toHaveBeenCalled();
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP', payload: { count: 2 } });
});
it('Not now from Settings closes only the intro', () => {
  mockRootRoutes = [{ name: '(drawer)' }, { name: '(settings-flow)' }, { name: 'backup-intro' }];
  show(<BackupIntroScreen />);
  press('backup-not-now');
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP', payload: { count: 1 } });
});
it('keeps one session across the pages and starts afresh once the journey closes', () => {
  const plan = buildVerifyPlan(mockPhrase.split(' '), 123);
  show(<BackupIntroScreen />);
  mockRootRoutes = [...JOURNEY, { name: 'backup-words' }, { name: 'backup-verify' }];
  show(<BackupWordsScreen />);
  show(<BackupVerifyScreen />);
  answer(plan[0].answerIndex);
  show(<SessionProbe />);
  expect(view.root.findByProps({ testID: 'probe' }).props).toMatchObject({
    words: 12,
    position: 1,
  });
  // The last backup page closes: answers and the phrase go with it.
  mockRootRoutes = [{ name: '(drawer)' }];
  show(<SessionProbe />);
  expect(view.root.findByProps({ testID: 'probe' }).props).toMatchObject({
    words: 0,
    position: 0,
  });
  expect(mockLog).toHaveBeenCalledWith('backup.flow.abandoned');
  // The next journey opens once and asks again.
  mockRootRoutes = JOURNEY;
  show(<BackupIntroScreen />);
  expect(mockLog.mock.calls.filter(([event]) => event === 'backup.flow.opened')).toHaveLength(2);
});
it('clears the mnemonic and resets when routes are nested under Expo Router __root', () => {
  mockRootRoutes = [{ name: '__root', state: { routes: JOURNEY } }];
  show(<BackupIntroScreen />);
  show(<BackupWordsScreen />);
  show(<SessionProbe />);
  expect(view.root.findByProps({ testID: 'probe' }).props).toMatchObject({ words: 12 });
  mockRootRoutes = [{ name: '__root', state: { routes: [{ name: '(drawer)' }] } }];
  show(<SessionProbe />);
  expect(view.root.findByProps({ testID: 'probe' }).props).toMatchObject({ words: 0, position: 0 });
  expect(mockLog).toHaveBeenCalledWith('backup.flow.abandoned');
});
it('each answer fires one haptic: what it turned out to be, never a press tap as well', () => {
  const plan = buildVerifyPlan(mockPhrase.split(' '), 123);
  show(<BackupVerifyScreen />);
  /** The finger lands on the choice (the press-in a real touch delivers), then lifts. */
  const tapChoice = (index: number) => {
    const target = view.root.find(
      (node) =>
        node.props.testID === `backup-choice-${index}` &&
        typeof node.props.onPressIn === 'function' &&
        typeof node.type !== 'string'
    );
    act(() => {
      target.props.onPressIn({});
    });
    press(`backup-choice-${index}`);
    act(() => jest.advanceTimersByTime(250));
  };
  const wrong = (plan[0].answerIndex + 1) % 3;
  mockHaptic.mockClear();
  tapChoice(wrong);
  expect(mockHaptic.mock.calls).toEqual([['notification:error']]);
  mockHaptic.mockClear();
  tapChoice(plan[0].answerIndex);
  expect(mockHaptic.mock.calls).toEqual([['impact:light']]);
  for (const question of plan.slice(1, -1)) answer(question.answerIndex);
  mockHaptic.mockClear();
  tapChoice(plan[plan.length - 1].answerIndex);
  expect(mockHaptic.mock.calls).toEqual([['notification:success']]);
});
