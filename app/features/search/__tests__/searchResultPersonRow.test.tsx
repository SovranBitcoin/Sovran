/**
 * A person in Search results is one tap target: it opens their profile, where
 * Send Money lives. The row carries no Pay button of its own.
 */
import type React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

import type { SearchListItem } from '@/features/search/lib/searchSections';
import { SearchResultRows } from '@/shared/ui/composed/search/SearchResultRows';
import { ListRow } from '@/shared/ui/composed/ListRow';
import { Text } from '@/shared/ui/primitives/Text';
import { RowStatsAccentSpacer } from '@/shared/ui/composed/RowStatsAccent';

let mockDomainStatus: 'pending' | 'verified' = 'pending';
const mockButtons: Record<string, unknown>[] = [];
const mockNavigateToProfile = jest.fn();
const mockStartContactSend = jest.fn();

jest.mock('wallet/react', () => ({ usePaymentFlowMachine: () => ({}) }), { virtual: true });
jest.mock('@/runtime/WalletProjection', () => ({ useWalletContext: () => ({}) }));
jest.mock('@/features/send/components/DetectedActionRow', () => ({
  DetectedActionRow: () => null,
}));
jest.mock('@/features/send/lib/startContactSend', () => ({
  startContactSend: (...args: unknown[]) => mockStartContactSend(...args),
}));
jest.mock('@/features/search/lib/navigateToProfile', () => ({
  navigateToProfile: (pubkey: string) => mockNavigateToProfile(pubkey),
}));
jest.mock('@/features/payments/components/NoResultsFound', () => ({ NoResultsFound: () => null }));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: {} }));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) => {
    const { INVARIANT_WHITE } = jest.requireActual('@/shared/lib/brandColors');
    return Array.isArray(tokens) ? tokens.map(() => INVARIANT_WHITE) : INVARIANT_WHITE;
  },
}));
jest.mock('@/shared/lib/logger', () => {
  const silent: object = new Proxy(() => undefined, { get: () => silent });
  return new Proxy({}, { get: (_target, key) => (key === '__esModule' ? false : silent) });
});
jest.mock('@/shared/stores/runtime/clearPaymentContext', () => ({
  clearPaymentContext: jest.fn(),
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({ useCachedProfileStats: () => undefined }));
jest.mock('@/shared/hooks/useNip05Verification', () => ({
  useNip05Verification: () => ({ state: { status: mockDomainStatus } }),
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/ui/composed/AmountFormatter', () => ({ AmountFormatter: () => null }));
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: () => null }));
jest.mock('@/shared/ui/composed/AnimatedCountValue', () => ({ useCountRollIn: () => ({}) }));
jest.mock('@/shared/ui/primitives/Avatar', () => ({ Avatar: () => null }));
jest.mock('@/shared/ui/primitives/SelectableCheck', () => ({ SelectableCheck: () => null }));
jest.mock('@/shared/ui/primitives/PressableFeedback', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    PressableFeedback: Object.assign(
      (props: object) =>
        jest.requireActual<typeof import('react')>('react').createElement(View, props),
      { Scale: View, Ripple: () => null }
    ),
  };
});
jest.mock('@/shared/ui/composed/EmptyState', () => ({ EmptyState: () => null }));
jest.mock('@/shared/ui/composed/FollowBadge', () => ({ FollowBadge: () => null }));
jest.mock('@/shared/ui/composed/List', () => ({
  List: ({
    data,
    renderItem,
  }: {
    data: SearchListItem[];
    renderItem: (info: { item: SearchListItem }) => React.ReactNode;
    // One row is all this file renders.
  }) => (data[0] ? renderItem({ item: data[0] }) : null),
}));
jest.mock('@/shared/ui/primitives/Button', () => ({
  Button: (props: Record<string, unknown>) => {
    mockButtons.push(props);
    return null;
  },
}));

const BOB = 'b4'.repeat(32);
const person: SearchListItem = {
  type: 'person',
  id: `person:${BOB}`,
  pubkey: BOB,
  source: 'search',
  profile: { displayName: 'Bob', lud16: 'bob@example.com' },
  isLoadingProfile: false,
};

it('opens the profile on tap and has no Pay button', () => {
  const screen = render(
    <SearchResultRows items={[person]} status="ready" searchQuery="bob" remoteQueryLength={3} />
  );

  expect(mockButtons).toEqual([]);
  fireEvent.press(screen.getByTestId(`contact-row:nostr:${BOB}`));
  expect(mockNavigateToProfile).toHaveBeenCalledWith(BOB);
  expect(mockStartContactSend).not.toHaveBeenCalled();
});

beforeEach(() => {
  mockDomainStatus = 'pending';
});

function result(item: SearchListItem) {
  return <SearchResultRows items={[item]} status="ready" searchQuery="bob" remoteQueryLength={3} />;
}

it('paints a known name and measured zero while the missing photo and reach are unresolved', () => {
  const hit = { ...person, profile: { name: 'Bob', score: 0 }, isLoadingProfile: true };
  const row = render(result(hit));
  const visibleText = () =>
    row
      .UNSAFE_getAllByType(Text)
      .filter((node) => !node.props.loading)
      .flatMap((node) => node.props.children);
  expect(visibleText()).toEqual(expect.arrayContaining(['Bob', '0']));
  expect(visibleText()).not.toContain('—');
  row.rerender(
    result({ ...hit, isLoadingProfile: false, profile: { ...hit.profile, followers: 12 } })
  );
  expect(visibleText()).toEqual(expect.arrayContaining(['Bob', '0', '12']));
});

it('allocates the mint rating line before the rating arrives', () => {
  const mint = {
    type: 'mint',
    id: 'mint:example',
    mintUrl: 'https://mint.example',
    owned: false,
  } as const;
  const row = render(result(mint));
  expect(row.UNSAFE_getByType(RowStatsAccentSpacer)).toBeTruthy();
  row.rerender(result({ ...mint, kymScore: 4.5, reviewCount: 10 }));
  expect(row.UNSAFE_getAllByType(Text).some((node) => node.props.children?.[0] === '4.5')).toBe(
    true
  );
});

it('uses the same one-line handle for pending and verified with the verdict on the button', () => {
  const address = 'some.long.identifier@search.example';
  const hit = { ...person, profile: { name: 'Bob', nip05: address } };
  const row = render(result(hit));
  const domainText = () =>
    row.UNSAFE_getAllByType(Text).find((node) => node.props.children === address);
  const label = () => row.getByTestId(`contact-row:nostr:${BOB}`).props.accessibilityLabel;
  expect(label()).toContain('Checking domain');
  expect(domainText()?.props.numberOfLines).toBe(1);
  const pending = domainText();
  mockDomainStatus = 'verified';
  row.rerender(result({ ...hit, profile: { ...hit.profile, followers: 35 } }));
  expect(domainText()).toBe(pending);
  expect(label()).toContain('Domain matches this key');
  expect(label()).toContain('35 followers');
});

it('reserves just the title and accent while a bare pubkey loads', () => {
  const row = render(result({ ...person, profile: undefined, isLoadingProfile: true }));
  expect(row.UNSAFE_getAllByType(Text).filter((node) => node.props.size === 14)).toHaveLength(0);
});

it('does not let an in-flight search open a placeholder as a profile', () => {
  const row = render(
    <SearchResultRows items={[]} status="loading" searchQuery="bob" remoteQueryLength={3} />
  );
  const placeholder = row.UNSAFE_getByType(ListRow);
  expect(placeholder.props.testID).toBe('contact-row:nostr:placeholder-0');
  expect(placeholder.props.onPress).toBeUndefined();
});

it('reserves two metadata lines at large text sizes before a domain or count is known', () => {
  const dimensions = jest.requireActual('react-native-web/dist/exports/useWindowDimensions');
  const size = jest.spyOn(dimensions, 'default').mockReturnValue({
    width: 260,
    height: 720,
    scale: 2,
    fontScale: 2,
  });
  try {
    const hit = { ...person, profile: { name: 'Bob' } };
    const row = render(result(hit));
    expect(row.UNSAFE_getAllByType(RowStatsAccentSpacer)).toHaveLength(2);
    row.rerender(result({ ...hit, profile: { ...hit.profile, nip05: 'bob@search.example' } }));
    expect(row.UNSAFE_getAllByType(RowStatsAccentSpacer)).toHaveLength(1);
    row.rerender(
      result({ ...hit, profile: { ...hit.profile, nip05: 'bob@search.example', followers: 1250 } })
    );
    expect(row.UNSAFE_queryAllByType(RowStatsAccentSpacer)).toHaveLength(0);
    expect(row.getByTestId(`contact-row:nostr:${BOB}`).props.accessibilityLabel).toContain(
      '1250 followers'
    );
  } finally {
    size.mockRestore();
  }
});
