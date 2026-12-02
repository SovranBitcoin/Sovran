import { act, create } from 'react-test-renderer';
import { ChatScreen } from '@/shared/ui/composed/chat/ChatScreen';
import { LiquidChatComposer } from '@/shared/ui/composed/chat/LiquidChatComposer';
import type { Logger } from '@/shared/lib/logger';

// Native seams follow chatScreenLoading.test.tsx; the send path (useLoggedChatSend) stays real.
jest.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  Keyboard: { dismiss: jest.fn() },
  StyleSheet: { absoluteFill: {} },
  Platform: { OS: 'ios', select: (values: { default: unknown }) => values.default },
}));
jest.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 0 }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 12, left: 0, right: 0 }),
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardStickyView: jest.requireMock<typeof import('react-native')>('react-native').View,
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0, get: () => 0 } }),
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: jest.requireMock<typeof import('react-native')>('react-native').View },
  useAnimatedStyle: (factory: () => object) => factory(),
  FadeIn: { duration: () => undefined },
}));
jest.mock('@shopify/flash-list', () => ({ FlashList: () => null }));
jest.mock('@/shared/ui/composed/chat/LiquidChatComposer', () => ({
  LiquidChatComposer: () => null,
}));
jest.mock('@/shared/ui/composed/chat/ChatMessageBubble', () => ({ ChatMessageBubble: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({
  View: jest.requireMock<typeof import('react-native')>('react-native').View,
}));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: 'Pressable' }));
jest.mock('@/shared/ui/primitives/Skeleton', () => ({ Skeleton: 'Skeleton' }));
jest.mock('@/shared/lib/logger', () => ({ chatLog: {} }));

beforeAll(() => Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }));

const log = { info: jest.fn(), warn: jest.fn(), debug: jest.fn() } as unknown as Logger;

async function renderChat(onSend: (text: string) => unknown) {
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<ChatScreen surface="test" log={log} onSend={onSend} messages={[]} />);
  });
  const composer = () => renderer.root.findByType(LiquidChatComposer);
  const type = (text: string) => act(async () => composer().props.onChangeText(text));
  const submit = () => act(async () => composer().props.onSend());
  return { renderer, composer, type, submit };
}

it('clears the draft once the send is under way', async () => {
  const onSend = jest.fn(async () => {});
  const chat = await renderChat(onSend);
  await chat.type('hello');
  await chat.submit();
  expect(onSend).toHaveBeenCalledWith('hello');
  expect(chat.composer().props.value).toBe('');
  await act(async () => chat.renderer.unmount());
});

it('gives the text back when the send fails', async () => {
  const chat = await renderChat(async () => {
    throw new Error('relay down');
  });
  await chat.type('hello');
  await chat.submit();
  expect(chat.composer().props.value).toBe('hello');
  await act(async () => chat.renderer.unmount());
});

it('gives the text back when a second send is dropped while the first is still sending', async () => {
  let finish!: () => void;
  const onSend = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const chat = await renderChat(onSend);
  await chat.type('first');
  await chat.submit();
  await chat.type('second');
  await chat.submit();
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(chat.composer().props.value).toBe('second');
  await act(async () => finish());
  expect(chat.composer().props.value).toBe('second');
  await act(async () => chat.renderer.unmount());
});

it('keeps newer typing instead of restoring a failed send over it', async () => {
  let fail!: (error: Error) => void;
  const chat = await renderChat(() => new Promise<void>((_, reject) => (fail = reject)));
  await chat.type('hello');
  await chat.submit();
  await chat.type('next message');
  await act(async () => fail(new Error('relay down')));
  expect(chat.composer().props.value).toBe('next message');
  await act(async () => chat.renderer.unmount());
});
