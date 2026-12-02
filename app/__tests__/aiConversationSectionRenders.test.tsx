/**
 * @jest-environment node
 *
 * The conversation card follows one session. Another conversation changing
 * (a reply streaming into a different chat) must not render it again.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { create } from 'zustand';

import { AiConversationSection } from '@/features/transactions/components/detail/AiConversationSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Session = {
  id: string;
  title: string;
  messages: { id: string; role: 'user' | 'assistant'; content: string }[];
};
const session = (id: string, reply: string): Session => ({
  id,
  title: id,
  messages: [
    { id: `${id}-q`, role: 'user', content: 'prompt' },
    { id: `${id}-a`, role: 'assistant', content: reply },
  ],
});

const mockStore = create<{ sessions: Session[] }>(() => ({ sessions: [] }));
let mockRenders = 0;

const stub = (name: string) => (props: { children?: React.ReactNode }) =>
  jest.requireActual<typeof import('react')>('react').createElement(name, null, props.children);
jest.mock('@/shared/stores/profile/routstrStore', () => ({
  useRoutstrStore: (select: (state: { sessions: Session[] }) => unknown) => mockStore(select),
}));
jest.mock('@/shared/ui/primitives/Text', () => ({
  Text: ({ children }: { children: React.ReactNode }) => {
    mockRenders += 1;
    return children;
  },
}));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: stub('Surface') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: stub('View') }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: stub('HStack') }));
jest.mock('assets/icons', () => ({ __esModule: true, default: stub('Icon') }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'c' }));
jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => children,
}));

const group = { sessionId: 'a', messageId: 'a-a', model: 'm' };

let tree: TestRenderer.ReactTestRenderer | undefined;
afterEach(() => act(() => tree?.unmount()));

function mount() {
  act(() => mockStore.setState({ sessions: [session('a', 'one'), session('b', 'other')] }));
  mockRenders = 0;
  act(() => {
    tree = TestRenderer.create(<AiConversationSection group={group} />);
  });
  return mockRenders;
}

describe('AiConversationSection', () => {
  it('draws the card again when its own conversation changes', () => {
    const first = mount();
    expect(first).toBeGreaterThan(0);
    act(() => {
      const [a, b] = mockStore.getState().sessions;
      mockStore.setState({ sessions: [session('a', 'two'), b] });
      void a;
    });
    expect(mockRenders).toBeGreaterThan(first);
  });

  it('does not draw the card again when another conversation changes', () => {
    const first = mount();
    act(() => {
      const [a] = mockStore.getState().sessions;
      mockStore.setState({ sessions: [a, session('b', 'streamed')] });
    });
    expect(mockRenders).toBe(first);
  });
});
