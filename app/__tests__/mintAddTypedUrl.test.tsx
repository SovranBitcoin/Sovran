/**
 * @jest-environment node
 *
 * A mint address typed into Add Mint (`MintAddScreen`): the row for it is
 * listed only once the mint at exactly that address has answered, carries that
 * mint's info, and goes the moment the address changes. While the address is
 * asked, and when the check fails, the empty list says so.
 *
 * The real screen and validation hook run with fake timers. The search field
 * is a setter the test drives, `fetchMintInfo` (the app's own /v1/info client)
 * gives deferred answers the test settles, and the list is a host element that
 * also records every set of rows it was ever handed.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { err, ok, type Result } from 'neverthrow';
import type { GetInfoResponse } from '@cashu/cashu-ts';

import { MintAddScreen } from '@/features/mint/screens/MintAddScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockHost(name: string) {
  return (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement(name, props, props.children as React.ReactNode);
  };
}

type Answer = Result<GetInfoResponse, Error>;
const mockCalls: { url: string; settle: (answer: Answer) => void }[] = [];
jest.mock('@/shared/lib/apiClient', () => ({
  ...jest.requireActual<typeof import('@/shared/lib/apiClient')>('@/shared/lib/apiClient'),
  fetchMintInfo: (url: string) =>
    new Promise((resolve) => {
      mockCalls.push({ url, settle: resolve });
    }),
}));

let mockType: (query: string) => void = () => {};
jest.mock('@/shared/hooks/useHeaderSearch', () => ({
  useHeaderSearch: () => {
    const R = jest.requireActual<typeof import('react')>('react');
    const [searchQuery, setSearchQuery] = R.useState('');
    mockType = setSearchQuery;
    return {
      isSearching: true,
      searchQuery,
      clearKey: 0,
      onOpenSearch: jest.fn(),
      onCloseSearch: jest.fn(),
      onSearchChange: setSearchQuery,
    };
  },
}));
const mockRowsEverShown: { url: string }[] = [];
jest.mock('@/shared/ui/composed/List', () => ({
  List: (props: {
    data: { url: string }[];
    renderItem: (args: { item: { url: string } }) => React.ReactElement;
  }) => {
    const R = jest.requireActual<typeof import('react')>('react');
    mockRowsEverShown.push(...props.data);
    return R.createElement(
      'ListProbe',
      props,
      ...props.data.map((item) => R.cloneElement(props.renderItem({ item }), { key: item.url }))
    );
  },
}));

let mockDiscoveryResults: { url: string; name: string }[] = [];
let mockDiscoveryLoading = false;
jest.mock('@/features/mint/hooks/useMintSearch', () => ({
  useMintSearch: () => ({
    results: mockDiscoveryResults,
    loading: mockDiscoveryLoading,
    status: 'success',
    refresh: jest.fn(),
    availableUnits: [],
    matchCountByUnit: {},
  }),
}));
let mockKnownMints: { mintUrl: string }[] = [];
jest.mock('@/features/mint/hooks/useMintManagement', () => ({
  useMintManagement: () => ({ mints: mockKnownMints }),
}));
jest.mock('@/features/mint/hooks/useMintProfiles', () => ({ useMintProfiles: jest.fn() }));
jest.mock('@/features/mint/hooks/useMintPresence', () => ({ useMintPresence: () => ({}) }));
const mockStartImport = jest.fn();
jest.mock('@/features/mint/hooks/useMintImport', () => ({
  useMintImport: () => ({ state: null, start: mockStartImport }),
}));
jest.mock('@/features/mint/hooks/useStickyCurrencyTabs', () => ({
  useStickyCurrencyTabs: () => ({
    setTotalHeaderHeight: jest.fn(),
    handleScroll: jest.fn(),
    currencyTabs: null,
    headerSpacer: null,
  }),
}));
jest.mock('@/features/mint/components/MintCurrencyTabs', () => ({ MINT_CURRENCY_TABS_HEIGHT: 40 }));
jest.mock('expo-router', () => ({
  Stack: { Screen: mockHost('StackScreen') },
  useLocalSearchParams: () => ({}),
}));
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }));
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('@/navigation/headerItems', () => ({ withGlassHeaderItems: (o: unknown) => o }));
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string | readonly string[]) =>
    typeof token === 'string' ? 'c' : token.map(() => 'c'),
}));
jest.mock('@/shared/ui/composed/Screen', () => ({ Screen: mockHost('Screen') }));
jest.mock('@/shared/ui/composed/EmptyState', () => ({ EmptyState: mockHost('EmptyState') }));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: mockHost('BottomButtons'),
}));
jest.mock('@/shared/ui/composed/ButtonHandler', () => ({
  ButtonHandler: mockHost('ButtonHandler'),
}));
jest.mock('@/shared/ui/composed/ContactRow', () => ({
  ContactRow: mockHost('ContactRow'),
  mintIdentity: () => ({}),
}));
jest.mock('@/shared/ui/composed/GlassSearchBar', () => ({
  GlassSearchBar: mockHost('GlassSearchBar'),
}));
jest.mock('@/shared/ui/composed/ScreenHeaderAction', () => ({
  ScreenHeaderAction: mockHost('ScreenHeaderAction'),
}));
jest.mock('@/shared/blocks/status', () => ({ LoadingIndicator: mockHost('LoadingIndicator') }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: mockHost('Button') }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('@/shared/ui/primitives/View/Spacer', () => ({ Spacer: mockHost('Spacer') }));
jest.mock('@/shared/lib/popup', () => ({ staticPopup: jest.fn() }));
jest.mock('@/shared/lib/logger', () => {
  const log: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  log.child = () => log;
  const named: Record<string, unknown> = {
    redactError: (e: unknown) => e,
    useLifecycleLogger: jest.fn(),
    mintUrlLogFields: () => ({}),
  };
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

function info(name: string): GetInfoResponse {
  const partial = { name };
  return partial as unknown as GetInfoResponse;
}
const infoA = info('Mint A');

let renderer: TestRenderer.ReactTestRenderer;
async function render() {
  await act(async () => {
    renderer = TestRenderer.create(<MintAddScreen />);
  });
}
const list = () => renderer.root.findByType('ListProbe' as never);
const shownRows = () => list().props.data as Record<string, unknown>[];
type EmptyProps = { title: string; action?: React.ReactElement<{ onPress: () => void }> };
const emptyState = () => (list().props.ListEmptyComponent as React.ReactElement<EmptyProps>).props;

const type = (query: string) => act(() => mockType(query));
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
const settle = (index: number, answer: Answer) =>
  act(async () => {
    mockCalls[index]!.settle(answer);
  });

beforeEach(() => {
  jest.useFakeTimers();
  mockCalls.length = 0;
  mockRowsEverShown.length = 0;
  mockDiscoveryLoading = false;
  mockKnownMints = [];
  mockDiscoveryResults = [];
});
afterEach(() => {
  act(() => renderer?.unmount());
  jest.useRealTimers();
});

describe('a typed mint address', () => {
  it('is listed once its mint has answered, with that mint’s info', async () => {
    await render();
    type('Mint.A.com');
    wait(800);
    await settle(0, ok(infoA));

    expect(mockCalls.map((c) => c.url)).toEqual(['https://mint.a.com']);
    expect(shownRows()).toEqual([
      { url: 'https://mint.a.com', isPseudoMint: true, mintInfo: infoA, name: 'mint.a.com' },
    ]);
  });

  it('is never listed with the info of the address typed before it', async () => {
    await render();
    type('mint.a.com');
    wait(800);
    await settle(0, ok(infoA));

    mockRowsEverShown.length = 0;
    type('mint.a.comx');
    wait(800);

    // No row in any render since the keystroke: one that shows can be ticked.
    expect(mockRowsEverShown).toEqual([]);
    expect(shownRows()).toEqual([]);
  });

  it('is not listed by a late answer for the address typed before it', async () => {
    await render();
    type('mint.a.com');
    wait(800);
    type('mint a.com');
    wait(800);

    await settle(0, ok(infoA));

    expect(shownRows()).toEqual([]);
    expect(emptyState().title).toBe('This is not a mint address');
  });
});

describe('a mint address typed with www', () => {
  it('is asked, and listed, at the address as typed', async () => {
    await render();
    type('www.mint.a.com');
    wait(800);
    await settle(0, ok(infoA));

    expect(mockCalls.map((c) => c.url)).toEqual(['https://www.mint.a.com']);
    expect(shownRows()).toEqual([
      {
        url: 'https://www.mint.a.com',
        isPseudoMint: true,
        mintInfo: infoA,
        name: 'www.mint.a.com',
      },
    ]);
  });

  it('is selectable when the wallet already has the bare host', async () => {
    mockKnownMints = [{ mintUrl: 'https://mint.a.com' }];
    await render();
    type('www.mint.a.com');
    wait(800);
    await settle(0, ok(infoA));

    expect(shownRows().map((row) => row.url)).toEqual(['https://www.mint.a.com']);
  });

  it('lists the validated issuer above a bare discovery row named for the www host', async () => {
    mockDiscoveryResults = [{ url: 'https://mint.a.com', name: 'www.mint.a.com' }];
    await render();
    type('www.mint.a.com');
    wait(800);
    await settle(0, ok(infoA));
    expect(shownRows().map((row) => row.url)).toEqual([
      'https://www.mint.a.com',
      'https://mint.a.com',
    ]);
    const row = renderer.root
      .findAllByType('ContactRow' as never)
      .find((node) => node.props.testID === 'contact-row:mint:https://www.mint.a.com')!;
    await act(() => row.props.onToggle());
    const footer = renderer.root.findByType('Screen' as never).props.footer;
    await act(async () => footer.props.children.props.buttons[0].onPress());
    expect(mockStartImport).toHaveBeenCalledWith(new Set(['https://www.mint.a.com']));
  });
});

describe('the empty list under a typed mint address', () => {
  it('says the address is being checked, from the first keystroke until the mint answers', async () => {
    await render();
    type('mint.a.com');
    expect(emptyState().title).toBe('Checking this address');
    wait(800);
    expect(emptyState().title).toBe('Checking this address');

    await settle(0, ok(infoA));
    expect(shownRows()).toHaveLength(1);
  });

  it('says no mint answered, and Try again asks the same address once more', async () => {
    await render();
    type('mint.a.com');
    wait(800);
    await settle(0, err(new Error('timeout')));

    expect(emptyState().title).toBe('No mint answered at this address');
    act(() => emptyState().action!.props.onPress());
    expect(emptyState().title).toBe('Checking this address');
    wait(800);
    expect(mockCalls.map((c) => c.url)).toEqual(['https://mint.a.com', 'https://mint.a.com']);

    await settle(1, ok(infoA));
    expect(shownRows()).toHaveLength(1);
  });

  it('offers no retry for text that is not an address', async () => {
    await render();
    type('mint a.com');
    wait(800);

    expect(emptyState()).toMatchObject({ title: 'This is not a mint address', action: undefined });
    expect(mockCalls).toHaveLength(0);
  });

  it('keeps the search wording for a word that is not an address', async () => {
    await render();
    type('minibits');
    wait(800);

    expect(emptyState().title).toBe('No mints found matching your search');
    expect(mockCalls).toHaveLength(0);
  });
});

describe('a typed mint address while the mint list is still loading', () => {
  beforeEach(() => {
    mockDiscoveryLoading = true;
  });
  const isSkeleton = () => shownRows().some((row) => 'isSkeleton' in row);

  it('shows the list skeleton for a word that is not an address', async () => {
    await render();
    type('minibits');
    wait(800);

    expect(isSkeleton()).toBe(true);
  });

  it('says the address is being checked instead of showing the skeleton', async () => {
    await render();
    type('mint.a.com');

    expect(isSkeleton()).toBe(false);
    expect(emptyState().title).toBe('Checking this address');
  });

  it('says no mint answered and offers Try again instead of showing the skeleton', async () => {
    await render();
    type('mint.a.com');
    wait(800);
    await settle(0, err(new Error('timeout')));

    expect(isSkeleton()).toBe(false);
    expect(emptyState().title).toBe('No mint answered at this address');
    expect(emptyState().action).toBeDefined();
  });
});
