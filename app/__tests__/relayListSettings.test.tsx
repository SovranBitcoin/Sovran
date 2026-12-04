/**
 * @jest-environment node
 *
 * Network relay editing through real sessions, reads and the relay-list store.
 * Network, signing, account, storage and heavy visual primitives are fixtures.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { RelayListSettings } from '@/features/settings/components/RelayListSettings';

import { errAsync, okAsync } from 'neverthrow';

import { useRelayListStore } from '@/shared/lib/nostr/outbox/relayListStore';
import { forgetSilentRelays } from '@/shared/lib/nostr/ownReplaceableEvent';
import { asVerified, fakeClient, fakeSigned, type FakeClient } from './helpers/fakeNostrClient';
import { relayEditCopy } from 'copy/prompts';

const OWN = 'a0'.repeat(32);
type RelayEvent = {
  kind: number;
  pubkey: string;
  created_at: number;
  id: string;
  tags: string[][];
};

const mockPublish = jest.fn();
const mockAfterSign = jest.fn();
/** Per relay, the kind 10002s it holds, or `fail` for one whose read throws. */
const mockHeld = new Map<string, RelayEvent[] | 'fail'>();
const mockAsked: string[] = [];
/** Relays answer once this settles. */
let mockReadGate: Promise<void> = Promise.resolve();
const mockProfile = { activeAccountIndex: 0, profiles: [{ accountIndex: 0, pubkey: OWN }] };
const mockProfileListeners = new Set<(state: typeof mockProfile) => void>();
jest.mock('nostr-tools/pure', () =>
  jest.requireActual('./helpers/fakeNostrClient').pureTrustingFakeEvents()
);
jest.mock('@/shared/lib/nostr/publish', () => ({
  publishEvent: (...args: unknown[]) => mockPublish(...args),
}));
jest.mock('@/shared/stores/global/profileStore', () => ({
  ...jest
    .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
    .activeAccountReaders(
      () => mockProfile,
      (listener) => {
        mockProfileListeners.add(listener);
        return () => {
          mockProfileListeners.delete(listener);
        };
      }
    ),
}));
jest.mock('@/shared/lib/logger', () => {
  // Every export is a silent logger that is also callable (`redactError`, hooks).
  const silent: object = new Proxy(() => undefined, { get: () => silent });
  return new Proxy({}, { get: (_target, key) => (key === '__esModule' ? false : silent) });
});
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  }),
}));

const NOW_SEC = 1_790_000_000;
const MINE = 'wss://mine.example/';
const OLD = 'wss://old.example/';
const store = () => useRelayListStore.getState();

/** The account's signer: each event it signs is told to `mockAfterSign`. */
function ownSigner() {
  return {
    pubkey: OWN,
    sign: (template: Parameters<typeof fakeSigned>[0]) => {
      const event = { ...fakeSigned(template, OWN), id: 'e'.repeat(64) };
      mockAfterSign();
      return event;
    },
  };
}

function relayFake(): FakeClient {
  return fakeClient({
    signer: ownSigner(),
    subscribeRelay: (url, _filters, handlers) => {
      mockAsked.push(url);
      const held = mockHeld.get(url) ?? [];
      // A relay whose request cannot be made fails the read at once.
      if (held === 'fail') {
        handlers.onError?.(new Error('relay failed'));
        return { stop: () => undefined };
      }
      void mockReadGate.then(() => {
        for (const event of held)
          handlers.onEvent(asVerified({ ...event, content: '', sig: 'sig' }));
        handlers.onEose();
      });
      return { stop: () => undefined };
    },
  });
}

const remote = (tags: string[][], id = 'b', created_at = 200): RelayEvent => ({
  kind: 10002,
  pubkey: OWN,
  created_at,
  id: id.repeat(64),
  tags,
});
const mine = { url: MINE, read: true, write: true };

const sent = () => mockPublish.mock.calls[0][0];

beforeEach(() => {
  mockReadGate = Promise.resolve();
  jest.useFakeTimers({ now: NOW_SEC * 1000, doNotFake: ['nextTick', 'setImmediate'] });
  forgetSilentRelays();
  mockProfile.activeAccountIndex = 0;
  mockHeld.clear();
  mockAsked.length = 0;
  mockPublish.mockReset();
  mockAfterSign.mockReset();
  mockMenus.length = 0;
  mockPublish.mockImplementation(({ relays }: { relays: string[] }) =>
    okAsync({ accepted: relays.map((url) => ({ url, ok: true })) })
  );
  useRelayListStore.setState({
    entries: [{ url: MINE, read: true, write: true }],
    updatedAt: 100,
    hasPublished: true,
    source: 'local',
    discoveredFor: null,
  });
});

afterEach(() => {
  expect(mockProfileListeners.size).toBe(0);
  jest.useRealTimers();
});

jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'View' }));
jest.mock('react-native-web/dist/exports/Text', () => ({ __esModule: true, default: 'Text' }));
jest.mock('react-native-web/dist/exports/TextInput', () => ({
  __esModule: true,
  default: 'TextInput',
}));
jest.mock('react-native-web/dist/exports/Pressable', () => ({ __esModule: true, default: 'View' }));
jest.mock('react-native-web/dist/exports/Switch', () => ({ __esModule: true, default: 'Switch' }));
jest.mock('react-native', () => ({
  Text: 'Text',
  View: 'View',
  TextInput: 'TextInput',
  Switch: 'Switch',
  Pressable: 'View',
  StyleSheet: { flatten: (style: unknown) => style },
  Platform: { OS: 'ios' },
}));

jest.mock('react-native/Libraries/Utilities/Platform', () => ({
  OS: 'ios',
  select: (values: Record<string, unknown>) => values.ios ?? values.default,
}));

jest.mock('expo-router', () => ({
  useFocusEffect: (callback: () => void | (() => void)) =>
    jest.requireActual<typeof import('react')>('react').useEffect(callback, [callback]),
}));
jest.mock('@/shared/ui/composed/Section', () => {
  const Text = jest.requireMock('react-native').Text;
  return {
    Section: ({ title, children }: React.PropsWithChildren<{ title: string }>) => (
      <>
        {title ? <Text>{title}</Text> : null}
        {children}
      </>
    ),
  };
});
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: jest.requireMock('react-native').Text }));
jest.mock('@/shared/ui/primitives/Button', () => ({
  Button: ({
    text,
    loading = false,
    ...props
  }: {
    text: string;
    loading?: boolean;
    disabled?: boolean;
  }) => {
    const { Pressable, Text } = jest.requireMock('react-native');
    return (
      <Pressable
        accessible
        accessibilityRole="button"
        {...props}
        accessibilityState={{ disabled: props.disabled || loading, busy: loading }}>
        <Text>{text}</Text>
      </Pressable>
    );
  },
}));
jest.mock('@/shared/ui/primitives/Switch', () => ({
  Switch: ({
    isSelected,
    onSelectedChange,
    ...props
  }: {
    isSelected: boolean;
    onSelectedChange: (next: boolean) => void;
  }) => {
    const { Switch } = jest.requireMock('react-native');
    return <Switch value={isSelected} onValueChange={onSelectedChange} {...props} />;
  },
}));
jest.mock('@/shared/ui/composed/Notice', () => ({
  Notice: ({ description, testID }: { description: string; testID?: string }) => {
    const { Text } = jest.requireMock('react-native');
    return <Text testID={testID}>{description}</Text>;
  },
}));
jest.mock('@/assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'black' }));
type MenuButton = { text: string; testID: string; selected?: boolean; onPress?: () => void };
const mockMenus: { title?: string; buttons: MenuButton[] }[] = [];
jest.mock('@/shared/lib/popup', () => ({
  actionMenuPopup: (payload: { title?: string; buttons: MenuButton[] }) => mockMenus.push(payload),
}));

/** Open a relay's menu while editing and press one of its choices. */
function choose(url: string, testIDPrefix: 'read-write' | 'read' | 'write' | 'remove') {
  fireEvent.press(screen.getByTestId(`settings-network-relay-row-${url}`));
  const menu = mockMenus[mockMenus.length - 1]!;
  const button = menu.buttons.find(
    (b) => b.testID === `settings-network-relay-${testIDPrefix}-${url}`
  );
  expect(button).toBeDefined();
  act(() => button!.onPress?.());
  return menu;
}

function mount() {
  return render(<RelayListSettings client={relayFake()} pubkey={OWN} />);
}

it.each([undefined, 'connecting'] as const)(
  'does not label an unchecked or connecting relay offline (%s)',
  (health) => {
    render(
      <RelayListSettings
        client={relayFake()}
        pubkey={OWN}
        health={health ? { [MINE]: health } : {}}
      />
    );
    // The host, what it is used for, and no health word until there is an answer.
    expect(screen.getByText('mine.example')).toBeOnTheScreen();
    expect(screen.getByText('Read and write')).toBeOnTheScreen();
    expect(screen.getByLabelText(`${MINE}, Read and write`)).toBeOnTheScreen();
  }
);

it('draws no empty relay card when the account has no relays saved', () => {
  useRelayListStore.setState({ entries: [] });
  mount();
  expect(screen.queryByTestId('relay-list-group')).not.toBeOnTheScreen();
});

it('says "1 relay", not "1 relays"', () => {
  expect(relayEditCopy.success(1)).toBe('Published to 1 relay.');
  expect(relayEditCopy.success(3)).toBe('Published to 3 relays.');
});

it('shows the known connection state for relays with an answer', () => {
  const { rerender } = render(
    <RelayListSettings client={relayFake()} pubkey={OWN} health={{ [MINE]: 'connected' }} />
  );
  expect(screen.getByLabelText(`${MINE}, Read and write, Online`)).toBeOnTheScreen();
  rerender(<RelayListSettings client={relayFake()} pubkey={OWN} health={{ [MINE]: 'failed' }} />);
  expect(screen.getByLabelText(`${MINE}, Read and write, Offline`)).toBeOnTheScreen();
  // Not pressable outside editing: there is nothing to change yet.
  expect(screen.queryByTestId(`settings-network-relay-row-${MINE}`)).not.toBeOnTheScreen();
});
async function start() {
  fireEvent.press(screen.getByRole('button', { name: 'Edit relays' }));
  expect(await screen.findByRole('button', { name: 'Review changes' })).toBeOnTheScreen();
}

it('reads before editing, keeps remote additions and permissions, and publishes only after review', async () => {
  mockHeld.set(MINE, [
    remote([
      ['r', MINE, 'read'],
      ['r', OLD],
    ]),
  ]);
  mount();
  expect(screen.queryByLabelText('Relay URL')).not.toBeOnTheScreen();
  await start();
  fireEvent.changeText(screen.getByLabelText('Relay URL'), 'wss://added.example');
  fireEvent.press(screen.getByRole('button', { name: 'Add relay' }));
  expect(store().entries).toEqual([mine]);
  expect(mockPublish).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByText('Add: wss://added.example/')).toBeOnTheScreen();
  expect(screen.queryByLabelText('Relay URL')).not.toBeOnTheScreen();
  fireEvent.press(screen.getByRole('button', { name: 'Publish relay list' }));
  expect(await screen.findByText(/^Published to /)).toBeOnTheScreen();
  expect(mockPublish).toHaveBeenCalledTimes(1);
  expect(sent().event.tags).toEqual([
    ['r', MINE, 'read'],
    ['r', OLD],
    ['r', 'wss://added.example/'],
  ]);
});

it('shows an old saved proposal only by explicit choice and reviews every lost relay and permission', async () => {
  mockHeld.set(MINE, [
    remote([
      ['r', MINE, 'read'],
      ['r', OLD],
    ]),
  ]);
  mount();
  await start();
  fireEvent.press(screen.getByRole('button', { name: 'Use saved proposal' }));
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByText(`Remove: ${OLD}`)).toBeOnTheScreen();
  expect(screen.getByText(`Change permissions: ${MINE}`)).toBeOnTheScreen();
  expect(mockPublish).not.toHaveBeenCalled();
});

it('shows the new comparison and requires another publish tap after an external edit', async () => {
  mockHeld.set(MINE, [remote([['r', MINE]])]);
  mount();
  await start();
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  mockHeld.set(MINE, [
    remote(
      [
        ['r', MINE],
        ['r', OLD],
      ],
      'c',
      201
    ),
  ]);
  fireEvent.press(screen.getByRole('button', { name: 'Publish relay list' }));
  expect(
    await screen.findByText(
      'Your list changed elsewhere. Review the updated changes before publishing.'
    )
  ).toBeOnTheScreen();
  expect(screen.getByText(`Remove: ${OLD}`)).toBeOnTheScreen();
  expect(mockPublish).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole('button', { name: 'Publish relay list' }));
  expect(await screen.findByText(/^Published to /)).toBeOnTheScreen();
  expect(sent().event.tags).toEqual([['r', MINE]]);
});

it('waits on failed reads with no editing controls or publication', async () => {
  mockHeld.set(MINE, 'fail');
  mount();
  fireEvent.press(screen.getByRole('button', { name: 'Edit relays' }));
  expect(
    await screen.findByText(
      'Your latest list could not be read. Connect and try again before editing.'
    )
  ).toBeOnTheScreen();
  expect(screen.queryByLabelText('Relay URL')).not.toBeOnTheScreen();
  expect(mockPublish).not.toHaveBeenCalled();
});

it('keeps a failed publication draft in memory, then rereads and requires review again', async () => {
  mockHeld.set(MINE, [
    remote([
      ['r', MINE],
      ['r', OLD],
    ]),
  ]);
  mount();
  await start();
  choose(OLD, 'remove');
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  mockPublish.mockReturnValueOnce(errAsync({ type: 'all-failed' }));
  fireEvent.press(screen.getByRole('button', { name: 'Publish relay list' }));
  expect(await screen.findByRole('button', { name: 'Read latest list' })).toBeOnTheScreen();
  expect(screen.queryByText(/^Published to /)).not.toBeOnTheScreen();
  expect(store().entries).toEqual([mine]);
  fireEvent.press(screen.getByRole('button', { name: 'Read latest list' }));
  expect(await screen.findByText(`Remove: ${OLD}`)).toBeOnTheScreen();
  expect(mockPublish).toHaveBeenCalledTimes(1);
});

it('says a list the relays took was published when it could not be recorded here', async () => {
  mockHeld.set(MINE, [remote([['r', MINE]])]);
  mount();
  await start();
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  mockPublish.mockImplementationOnce(({ relays }: { relays: string[] }) => {
    // The saved list changes during the send, as when a sync brings in a list.
    useRelayListStore.setState({ entries: [mine, { url: OLD, read: true, write: true }] });
    return okAsync({ accepted: relays.map((url) => ({ url, ok: true })) });
  });
  fireEvent.press(screen.getByRole('button', { name: 'Publish relay list' }));
  expect(
    await screen.findByText('Published, but your list changed meanwhile. Review again.')
  ).toBeOnTheScreen();
  expect(screen.queryByText(/^Could not publish/)).not.toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Read latest list' })).toBeOnTheScreen();
  expect(store().updatedAt).toBe(100);
});

it('cancels without saving, then reads the new base on re-entry', async () => {
  mockHeld.set(MINE, [
    remote([
      ['r', MINE],
      ['r', OLD],
    ]),
  ]);
  mount();
  await start();
  choose(OLD, 'remove');
  expect(screen.queryByTestId(`settings-network-relay-row-${OLD}`)).not.toBeOnTheScreen();
  fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  mockHeld.set(MINE, [remote([['r', OLD]], 'c', 201)]);
  await start();
  expect(screen.queryByTestId(`settings-network-relay-row-${MINE}`)).not.toBeOnTheScreen();
  expect(screen.getByTestId(`settings-network-relay-row-${OLD}`)).toBeOnTheScreen();
  expect(store().entries).toEqual([mine]);
  expect(mockPublish).not.toHaveBeenCalled();
});

it('disposes its session on leave and drops a late read after unmount', async () => {
  const client = relayFake();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockReadGate = gate;
  const view = render(<RelayListSettings client={client} pubkey={OWN} />);
  fireEvent.press(screen.getByRole('button', { name: 'Edit relays' }));
  view.unmount();
  release?.();
  await waitFor(() => expect(mockProfileListeners.size).toBe(0));
  expect(mockPublish).not.toHaveBeenCalled();
});

it('edits permissions only in memory and refuses a draft with no write relay', async () => {
  mockHeld.set(MINE, [remote([['r', MINE]])]);
  mount();
  await start();
  const menu = choose(MINE, 'read');
  // The menu offers the three uses and Remove, marking the current one.
  expect(menu.title).toBe('mine.example');
  expect(menu.buttons.map((b) => [b.text, b.selected ?? false])).toEqual([
    ['Read and write', true],
    ['Read only', false],
    ['Write only', false],
    ['Remove', false],
  ]);
  expect(screen.getByText('Read only')).toBeOnTheScreen();
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  expect(screen.getByText('Add a relay to write to, or restore defaults.')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Publish relay list' })).not.toBeOnTheScreen();
  expect(store().entries).toEqual([mine]);
  expect(mockPublish).not.toHaveBeenCalled();
});

describe('the 64-relay limit of the draft', () => {
  const relay = (i: number) => `wss://relay${i}.example.com/`;
  const holding = (count: number) =>
    mockHeld.set(MINE, [remote(Array.from({ length: count }, (_, i) => ['r', relay(i)]))]);
  const addRelay = (url: string) => {
    fireEvent.changeText(screen.getByLabelText('Relay URL'), url);
    fireEvent.press(screen.getByRole('button', { name: 'Add relay' }));
  };
  const LIMIT = 'You can keep up to 64 relays. Remove one to add another.';

  it('adds the 64th relay and refuses a 65th distinct one, saying why', async () => {
    holding(63);
    mount();
    await start();
    addRelay(relay(63));
    expect(screen.getByTestId(`settings-network-relay-row-${relay(63)}`)).toBeOnTheScreen();
    addRelay(relay(64));
    expect(screen.getByText(LIMIT)).toBeOnTheScreen();
    expect(screen.queryByTestId(`settings-network-relay-row-${relay(64)}`)).not.toBeOnTheScreen();
  });

  it('keeps a longer published list whole, and takes a new relay once it is back under the limit', async () => {
    holding(65);
    mount();
    await start();
    expect(screen.getByTestId(`settings-network-relay-row-${relay(64)}`)).toBeOnTheScreen();
    choose(relay(0), 'remove');
    addRelay(relay(99));
    expect(screen.getByText(LIMIT)).toBeOnTheScreen();
    choose(relay(1), 'remove');
    addRelay(relay(99));
    expect(screen.getByTestId(`settings-network-relay-row-${relay(99)}`)).toBeOnTheScreen();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

it('drops repeated publish taps while one publication is in progress', async () => {
  mockHeld.set(MINE, [remote([['r', MINE]])]);
  mount();
  await start();
  fireEvent.press(screen.getByRole('button', { name: 'Review changes' }));
  const button = screen.getByRole('button', { name: 'Publish relay list' });
  fireEvent.press(button);
  expect(screen.getByRole('button', { name: 'Publishing…', busy: true })).toBeOnTheScreen();
  fireEvent.press(button);
  expect(await screen.findByText(/^Published to /)).toBeOnTheScreen();
  expect(mockPublish).toHaveBeenCalledTimes(1);
});
