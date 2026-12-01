/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { FollowBadge } from '@/shared/ui/composed/FollowBadge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Optimistic = { value: boolean; pending?: boolean };
const state: {
  followingPubkeys: Record<string, boolean>;
  optimisticFollowsByPubkey: Record<string, Optimistic>;
} = { followingPubkeys: {}, optimisticFollowsByPubkey: {} };
let subscriptions = 0;
jest.mock('@/shared/stores/profile/nostrSocialStore', () => ({
  useNostrSocialStore: (select: (s: typeof state) => unknown) => {
    subscriptions += 1;
    return select(state);
  },
  selectIsFollowingPubkey: (pubkey: string) => (s: typeof state) =>
    s.optimisticFollowsByPubkey[pubkey]?.value ?? !!s.followingPubkeys[pubkey],
}));
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const THEME_COLOR = '#336699';
const requested: string[] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: readonly string[]) => {
    requested.push(...tokens);
    return tokens.map(() => THEME_COLOR);
  },
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: 'Icon' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/View/HStack', () => ({ HStack: 'HStack' }));

function render() {
  subscriptions = 0;
  requested.length = 0;
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<FollowBadge pubkey="abc" />);
  });
  return renderer;
}

beforeEach(() => {
  state.followingPubkeys = {};
  state.optimisticFollowsByPubkey = {};
});

describe('the follow badge', () => {
  it('draws nothing for someone the viewer does not follow', () => {
    expect(render().toJSON()).toBeNull();
  });

  it('says Following with a check for a follow in a published list', () => {
    state.followingPubkeys = { abc: true };
    const root = render().root;
    expect(root.findByType('Text' as never).props.children).toBe('Following');
    expect(root.findByType('Icon' as never).props.name).toBe('fluent:checkmark-16-filled');
  });

  it('says it is syncing for a follow no published list holds yet', () => {
    state.optimisticFollowsByPubkey = { abc: { value: true, pending: true } };
    const root = render().root;
    expect(root.findByType('Text' as never).props.children).toBe('Following · syncing');
    expect(root.findByType('Icon' as never).props.name).toBe('mdi:clock-outline');
  });

  it('subscribes once, and reads no theme colour while it draws nothing', () => {
    render();
    expect(subscriptions).toBe(1);
    expect(requested).toEqual([]);
  });
});
