/**
 * @jest-environment node
 *
 * Edit profile closes while its save is still sending, so it can be reopened
 * over that pending save. The real screen and the real save queue run; only
 * the relay publish is held. Whatever the user changed from what the editor
 * showed is what ends up published, whether or not the first send succeeds.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { err, ok, ResultAsync, type Result } from 'neverthrow';

import { SettingsEditProfileScreen } from '@/features/settings/screens/SettingsEditProfileScreen';
import { accountHolders } from '@/shared/lib/account/accountRegistry';
import {
  ingestOwnProfileMetadata,
  parseOwnProfileSnapshot,
} from '@/shared/lib/nostr/profile/publishOwnProfileMetadata';
import { publishEvent } from '@/shared/lib/nostr/publish/publishEvent';
import type { PublishError, PublishResult } from '@/shared/lib/nostr/publish/types';
import { forgetSilentRelays } from '@/shared/lib/nostr/ownReplaceableEvent';
import { useOwnProfileMetadataStore } from '@/shared/stores/profile/ownProfileMetadataStore';
import { popup } from '@/shared/lib/popup';
import { guardedRouter } from '@/shared/hooks/useGuardedRouter';
import type { RelaySubscriptionHandlers, UnsignedNostrEvent } from 'nostr/client';
import type { VerifiedEvent } from 'nostr-tools/pure';
import { asVerified, fakeClient, fakeSigned, fakeSigner } from './helpers/fakeNostrClient';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPubkey = 'a'.repeat(64);
const mockRelay = 'wss://relay.example/';
const mockSigner: { current: unknown } = { current: null };
const mockClient: { current: unknown } = { current: null };
jest.mock('wallet', () => ({ verifyNip05: jest.fn() }));
jest.mock('@/runtime/nostrClient', () => ({
  useNostrClient: () => ({ client: mockClient.current, isInitialized: true }),
}));
jest.mock('@/shared/lib/cashu/npcIdentity', () => ({ loadNpcIdentity: jest.fn() }));
jest.mock('@/shared/lib/cashu/npc', () => ({ getNpcAddress: () => 'me@npub.cash' }));
jest.mock('@/shared/hooks/useNip05Verification', () => ({
  useNip05Verification: () => ({ state: { status: 'verified' }, retry: jest.fn() }),
}));
jest.mock('@/shared/lib/logger', () => ({
  nostrLog: { info: jest.fn(), warn: jest.fn() },
  storeLog: { warn: jest.fn() },
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  withSkippedPersistWrites: (fn: () => void) => fn(),
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/stores/global/profileStore', () => {
  const state = {
    getActiveProfile: () => ({ pubkey: mockPubkey, accountIndex: 0 }),
    updateProfileMetadata: jest.fn(),
  };
  const useProfileStore = Object.assign(
    (select: (value: typeof state) => unknown) => select(state),
    { getState: () => state, subscribe: () => () => {} }
  );
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => useProfileStore.getState()),
  };
});
jest.mock('@/shared/lib/nostr/buildNostrDataLayer', () => ({ buildNostrDataLayer: () => null }));
jest.mock('@/shared/lib/nostr/publish/publishEvent', () => ({ publishEvent: jest.fn() }));
jest.mock('@/shared/lib/nostr/outbox/relayListStore', () => ({
  getOwnWriteRelays: () => [],
  getKnownOwnWriteRelays: () => [mockRelay],
}));
jest.mock('nostr-tools/pure', () =>
  jest.requireActual('./helpers/fakeNostrClient').pureTrustingFakeEvents()
);
jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { back: jest.fn() } }));
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => 'white' }));
jest.mock('@/shared/lib/popup', () => ({
  actionMenuPopup: jest.fn(),
  paramPopup: jest.fn(),
  popup: jest.fn(),
}));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('@/shared/stores/profile/ownedMediaStore', () => ({ useOwnedMediaStore: {} }));
jest.mock('@/shared/lib/nostr/media/mediaUpload', () => ({ uploadMedia: jest.fn() }));
jest.mock('@/shared/lib/nostr/media/mediaServerStore', () => ({ getMediaServer: jest.fn() }));
jest.mock('@/shared/lib/nostr/media/ownedBlobs', () => ({
  extractOwnedBlobsFromDescriptors: jest.fn(),
}));
jest.mock('@/shared/ui/primitives/Field', () => ({
  TextField: ({ children }: React.PropsWithChildren) => children,
  Label: () => null,
  Description: () => null,
  Input: () => null,
}));
jest.mock('@/assets/icons', () => ({ __esModule: true, default: () => null }));
jest.mock('react-native-svg', () => ({
  __esModule: true,
  default: () => null,
  Circle: () => null,
}));
jest.mock('@/shared/ui/composed/Nip05Identity', () => ({ Nip05Status: () => null }));
jest.mock('@/shared/ui/composed/CapsuleButton', () => ({ CapsuleButton: () => null }));
jest.mock('@/shared/ui/composed/Screen', () => ({
  Screen: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => (
    <>
      {children}
      {footer}
    </>
  ),
}));
jest.mock('@/shared/ui/composed/BottomButtons', () => ({
  BottomButtons: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@/shared/ui/primitives/Avatar', () => ({ Avatar: () => null }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: () => null }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: () => null }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: () => null }));

const CONFIRMED = {
  content: { name: 'Alice', display_name: 'Alice', about: 'Old bio' },
  createdAt: 10,
  eventId: 'b'.repeat(64),
};
const accepted = {
  eventId: 'e'.repeat(64),
  anyAccepted: true,
  accepted: [{ url: mockRelay, ok: true as const, durationMs: 1 }],
  failed: [],
  relayResults: [],
};
const refused = err<PublishResult, PublishError>({ type: 'all-failed', relayResults: [] });

/** Each relay publish waits here until the test answers it. */
let answers: ((result: Result<PublishResult, PublishError>) => void)[];
/** What the relay holds: the confirmed profile, then every accepted send. */
let relayEvent: VerifiedEvent;
const sent = () =>
  jest.mocked(publishEvent).mock.calls.map(([options]) => JSON.parse(options.event.content));

let screen: TestRenderer.ReactTestRenderer | null = null;
const control = (testID: string) => screen!.root.findByProps({ testID });
const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function open() {
  act(() => {
    screen = TestRenderer.create(<SettingsEditProfileScreen />);
  });
  await settle();
}
async function type(field: string, value: string) {
  await act(async () => control(`edit-profile-${field}`).props.onChangeText(value));
}
async function save() {
  act(() => void control('edit-profile-save').props.onPress());
  await settle();
}
function close() {
  act(() => screen?.unmount());
  screen = null;
}
async function answer(index: number, result: Result<PublishResult, PublishError>) {
  if (result.isOk()) relayEvent = asVerified(jest.mocked(publishEvent).mock.calls[index][0].event);
  answers[index](result);
  await settle();
}

let holdReads: (() => void)[] | null;
beforeEach(async () => {
  jest.clearAllMocks();
  forgetSilentRelays();
  void accountHolders.find((holder) => holder.name === 'nostr.profile-publish-flights')!.dispose();
  answers = [];
  holdReads = null;
  relayEvent = asVerified({
    kind: 0,
    pubkey: mockPubkey,
    content: JSON.stringify(CONFIRMED.content),
    created_at: CONFIRMED.createdAt,
    id: CONFIRMED.eventId,
    tags: [],
    sig: 'sig',
  });
  jest
    .mocked(publishEvent)
    .mockImplementation(() => new ResultAsync(new Promise((resolve) => answers.push(resolve))));
  const signer = fakeSigner(mockPubkey);
  signer.sign.mockImplementation((template: UnsignedNostrEvent) =>
    fakeSigned(template, mockPubkey)
  );
  mockSigner.current = signer;
  mockClient.current = fakeClient({
    signer,
    relays: [mockRelay],
    subscribeRelay: (_url: string, _filters: unknown, handlers: RelaySubscriptionHandlers) => {
      const reply = () => {
        handlers.onEvent(relayEvent);
        handlers.onEose();
      };
      if (holdReads) holdReads.push(reply);
      else void Promise.resolve().then(reply);
      return { stop: () => {} };
    },
  });
  useOwnProfileMetadataStore.setState({ latest: CONFIRMED, optimistic: null, history: {} });
  // First save: Alice → Alicia, closed while it is still sending.
  await open();
  await type('name', 'Alicia');
  await save();
  expect(guardedRouter.back).toHaveBeenCalledTimes(1);
  expect(answers).toHaveLength(1);
  close();
});
afterEach(close);

it.each([
  ['succeeds', ok<PublishResult, PublishError>(accepted)],
  ['fails', refused],
])('a name changed back over a pending save is published when that save %s', async (_, first) => {
  await open();
  expect(control('edit-profile-name').props.value).toBe('Alicia');
  await type('name', 'Alice');
  await type('about', 'New bio');
  await save();
  await answer(0, first);
  await answer(1, ok(accepted));

  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toEqual({ name: 'Alice', display_name: 'Alice', about: 'New bio' });
  expect(useOwnProfileMetadataStore.getState().latest?.content).toEqual(sent()[1]);
});

it.each([
  ['succeeds', ok<PublishResult, PublishError>(accepted)],
  ['fails', refused],
])('a pending name left alone stands only if that save lands: it %s', async (_, first) => {
  await open();
  await type('about', 'New bio');
  await save();
  await answer(0, first);
  await answer(1, ok(accepted));
  const name = first.isOk() ? 'Alicia' : 'Alice';
  expect(sent()[1]).toEqual({ name, display_name: name, about: 'New bio' });
});

it('changing the pending name back is a change on its own: Save is offered', async () => {
  await open();
  await type('name', 'Alice');
  expect(control('edit-profile-save').props.disabled).toBe(false);
});

it('a name changed back survives the refresh that brings the first save in', async () => {
  holdReads = [];
  await open();
  await type('name', 'Alice');
  await answer(0, ok(accepted));
  const reads = holdReads;
  holdReads = null;
  await act(async () => reads.forEach((reply) => reply()));
  await settle();
  expect(control('edit-profile-name').props.value).toBe('Alice');
  await save();
  await answer(1, ok(accepted));
  expect(sent()[1]).toMatchObject({ name: 'Alice', display_name: 'Alice' });
});

it('Try again on the refused first save cannot bring its name back over the newer one', async () => {
  await open();
  await type('name', 'Alice');
  await type('about', 'New bio');
  await save();
  // The refusal is reported; the second save has not been signed yet.
  holdReads = [];
  await answer(0, refused);
  const failed = jest.mocked(popup).mock.calls.at(-1)![0];
  act(() => void failed.buttons!.find((button) => button.text === 'Try again')!.onPress!());
  const reads = holdReads;
  holdReads = null;
  await act(async () => reads.forEach((reply) => reply()));
  await settle();
  for (let i = 1; i < answers.length; i++) await answer(i, ok(accepted));
  expect(useOwnProfileMetadataStore.getState().latest?.content).toEqual({
    name: 'Alice',
    display_name: 'Alice',
    about: 'New bio',
  });
});

describe('once the pending save is confirmed', () => {
  /** Another device renames the profile after this device's save landed. */
  const renameElsewhere = (content: Record<string, unknown> = {}) => {
    relayEvent = asVerified({
      ...relayEvent,
      id: 'd'.repeat(64),
      created_at: relayEvent.created_at + 5,
      content: JSON.stringify({ ...JSON.parse(relayEvent.content), ...bob, ...content }),
    });
  };
  const bob = { name: 'Bob', display_name: 'Bob' };
  const releaseReads = async () => {
    const reads = holdReads ?? [];
    holdReads = null;
    await act(async () => reads.forEach((reply) => reply()));
    await settle();
  };
  const signedFields = () => {
    const {
      createdAt: _at,
      eventId: _id,
      ...patch
    } = useOwnProfileMetadataStore.getState().optimistic!;
    return patch;
  };

  it('a refresh shows the newer name, and saving only the bio keeps it', async () => {
    holdReads = [];
    await open();
    expect(control('edit-profile-name').props.value).toBe('Alicia');
    await answer(0, ok(accepted));
    renameElsewhere();
    await releaseReads();
    expect(control('edit-profile-name').props.value).toBe('Bob');
    await type('about', 'New bio');
    await save();
    expect(signedFields()).toEqual({ about: 'New bio' });
    await answer(1, ok(accepted));
    expect(useOwnProfileMetadataStore.getState().latest?.content).toEqual({
      ...bob,
      about: 'New bio',
    });
  });

  it('a newer name the editor has not seen yet is kept too', async () => {
    await open();
    await answer(0, ok(accepted));
    renameElsewhere();
    await type('about', 'New bio');
    await save();
    expect(signedFields()).toEqual({ about: 'New bio' });
    expect(sent()[1]).toEqual({ ...bob, about: 'New bio' });
  });

  it('a newer name that arrives while the bio waits behind the pending save is kept', async () => {
    await open();
    await type('about', 'New bio');
    await save();
    holdReads = [];
    await answer(0, ok(accepted));
    renameElsewhere();
    await releaseReads();
    expect(signedFields()).toEqual({ about: 'New bio' });
    expect(sent()[1]).toEqual({ ...bob, about: 'New bio' });
  });

  it('a profile synced while the editor is open is followed by the untouched fields', async () => {
    await open();
    await type('about', 'New bio');
    await answer(0, ok(accepted));
    renameElsewhere({ about: 'Their bio' });
    await act(async () =>
      ingestOwnProfileMetadata(parseOwnProfileSnapshot(relayEvent)!, mockPubkey, 0)
    );
    expect(control('edit-profile-name').props.value).toBe('Bob');
    expect(control('edit-profile-about').props.value).toBe('New bio');
  });

  it('a lightning address left alone is not republished in another spelling', async () => {
    await answer(0, ok(accepted));
    renameElsewhere({ lud16: 'Bob@LN.Example' });
    await open();
    await type('about', 'New bio');
    await save();
    expect(signedFields()).toEqual({ about: 'New bio' });
    expect(sent()[1].lud16).toBe('Bob@LN.Example');
  });

  it('a save that failed behind it keeps its edits in the editor', async () => {
    await open();
    await type('name', 'Alice');
    await save();
    // The second save cannot be signed once the first lands: no signer.
    const signer = mockSigner.current;
    (mockClient.current as { signer: unknown }).signer = null;
    await answer(0, ok(accepted));
    (mockClient.current as { signer: unknown }).signer = signer;
    expect(control('edit-profile-name').props.value).toBe('Alice');
    expect(control('edit-profile-save').props.disabled).toBe(false);
    await save();
    expect(sent().at(-1)).toMatchObject({ name: 'Alice', display_name: 'Alice' });
  });
});

describe('a save every relay refused', () => {
  const sync = (id: string, name: string, secondsLater: number) =>
    act(async () => {
      relayEvent = asVerified({
        ...relayEvent,
        id: id.repeat(64),
        created_at: Math.floor(Date.now() / 1000) + secondsLater,
        content: JSON.stringify({ name, display_name: name, about: 'Old bio' }),
      });
      ingestOwnProfileMetadata(parseOwnProfileSnapshot(relayEvent)!, mockPubkey, 0);
    });
  const tryAgain = async () => {
    const failed = jest.mocked(popup).mock.calls.at(-1)![0];
    act(() => void failed.buttons!.find((button) => button.text === 'Try again')!.onPress!());
    await settle();
  };

  it('is not shown by a reopened editor, nor sent with another edit over a newer name', async () => {
    await answer(0, refused);
    await sync('d', 'Bob', 5);
    await open();
    expect(control('edit-profile-name').props.value).toBe('Bob');
    expect(control('edit-profile-save').props.disabled).toBe(true);
    await type('about', 'New bio');
    await save();
    await answer(1, ok(accepted));
    expect(sent()[1]).toEqual({ name: 'Bob', display_name: 'Bob', about: 'New bio' });
  });

  it('leaves the fields of an editor opened while it was sending', async () => {
    await open();
    expect(control('edit-profile-name').props.value).toBe('Alicia');
    await answer(0, refused);
    expect(control('edit-profile-name').props.value).toBe('Alice');
    expect(control('edit-profile-save').props.disabled).toBe(true);
  });

  it('is sent again by Try again, under what was saved since', async () => {
    await answer(0, refused);
    await open();
    await type('about', 'New bio');
    await save();
    await answer(1, ok(accepted));
    await tryAgain();
    await answer(2, ok(accepted));
    expect(sent()[2]).toEqual({ name: 'Alicia', display_name: 'Alicia', about: 'New bio' });
  });

  it('is sent again with one refused after it', async () => {
    await answer(0, refused);
    await open();
    await type('about', 'New bio');
    await save();
    await answer(1, refused);
    await tryAgain();
    expect(sent()[2]).toEqual({ name: 'Alicia', display_name: 'Alicia', about: 'New bio' });
  });

  it('refreshes never overwrite a field edited here, even through an equal value', async () => {
    await answer(0, ok(accepted));
    await open();
    await type('name', 'Bob');
    await sync('d', 'Bob', 5);
    await sync('f', 'Carol', 6);
    expect(control('edit-profile-name').props.value).toBe('Bob');
    await save();
    await answer(1, ok(accepted));
    expect(sent()[1]).toEqual({ name: 'Bob', display_name: 'Bob', about: 'Old bio' });
  });
});
