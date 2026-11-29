/**
 * @jest-environment node
 *
 * An account switch while a profile operation is waiting. Two waits exist:
 * for the saved mirror to be read (`fetchProfiles.ts`) and for the signature
 * checks of events the app read itself (`ingestProfileEvents`). What one
 * account queued or fetched must not be delivered into the next account's
 * data layer. The real data layer, entity cache and metadata store run.
 */
import type { facade } from 'nostr';

import type { NostrClient } from 'nostr/client';

import { resolveRecipientProfileFromRelays } from '@/features/send/lib/resolveRecipientProfile';
import { accountHolders } from '@/shared/lib/account/accountRegistry';
import { buildNostrDataLayer } from '@/shared/lib/nostr/buildNostrDataLayer';
import { ensureProfilesViaFacade, fetchProfilesViaFacade } from '@/shared/lib/nostr/fetchProfiles';
import { ingestProfileEvents } from '@/shared/lib/nostr/useEntityCache';
import { useNostrMetadataCache } from '@/shared/stores/global/nostrMetadataCache';

import { kind0, person } from '../../nostr/__tests__/signedEvents';

const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const CONTACT_OF_A = 'c'.repeat(64);
const CONTACT_OF_B = 'd'.repeat(64);

const mockDisk = new Map<string, string>();
let mockReleaseRead: (() => void) | null = null;
let mockHoldReads = false;
let mockOwnProfile: Record<string, unknown> | null = { pubkey: ACCOUNT_A };

jest.mock('@/shared/lib/logger', () => ({
  paymentLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  storeLog: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));
/** Settings → Network: whether the relay tier is on, and which relays it reads. */
let mockRelayTier = { enabled: true, relays: ['wss://relay.invalid'] };
jest.mock('@/shared/lib/nostr/nostrTierConfig', () => ({
  getNostrTierConfig: () => ({ primal: { enabled: false, urls: [] }, relay: mockRelayTier }),
}));
jest.mock('@/shared/stores/global/profileStore', () => {
  const useProfileStore = { getState: () => ({ getActiveProfile: () => mockOwnProfile }) };
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => useProfileStore.getState()),
  };
});
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async (key: string) => {
      if (mockHoldReads) await new Promise<void>((resolve) => (mockReleaseRead = resolve));
      return mockDisk.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => void mockDisk.set(key, value),
    removeItem: async (key: string) => void mockDisk.delete(key),
  }),
}));

const dataLayerHolder = () => accountHolders.find((entry) => entry.name === 'nostr.data-layer')!;

function layer(): facade.NostrDataLayer {
  const built = buildNostrDataLayer();
  if (!built) throw new Error('No data layer was built');
  return built;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** The saved mirror is being read and has not finished. */
async function whileTheMirrorIsBeingRead() {
  mockHoldReads = true;
  const reading = useNostrMetadataCache.persist.rehydrate();
  await settle();
  expect(useNostrMetadataCache.persist.hasHydrated()).toBe(false);
  return async () => {
    mockHoldReads = false;
    mockReleaseRead?.();
    await reading;
    await settle();
  };
}

/** The in-process switch: the active account changes and its layer is built. */
function switchToAccountB() {
  mockOwnProfile = { pubkey: ACCOUNT_B };
  return layer();
}

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  mockHoldReads = false;
  mockReleaseRead = null;
  mockOwnProfile = { pubkey: ACCOUNT_A };
  mockRelayTier = { enabled: true, relays: ['wss://relay.invalid'] };
  await dataLayerHolder().dispose();
  mockDisk.clear();
  useNostrMetadataCache.setState({ byPubkey: {} });
  await useNostrMetadataCache.persist.rehydrate();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('profiles a row asked for before the saved mirror was read', () => {
  it('go out on the layer that queued them once the read finishes', async () => {
    const finishRead = await whileTheMirrorIsBeingRead();
    const ensure = jest.spyOn(layer(), 'ensureProfiles');
    ensureProfilesViaFacade([CONTACT_OF_A]);
    await finishRead();
    expect(ensure).toHaveBeenCalledWith([CONTACT_OF_A], expect.anything());
  });

  it('are dropped when the account changed during the wait, and the next account keeps its own', async () => {
    const finishRead = await whileTheMirrorIsBeingRead();
    const ensureA = jest.spyOn(layer(), 'ensureProfiles');
    ensureProfilesViaFacade([CONTACT_OF_A]);

    const layerB = switchToAccountB();
    const ensureB = jest.spyOn(layerB, 'ensureProfiles');
    ensureProfilesViaFacade([CONTACT_OF_B]);
    await finishRead();

    expect(ensureA).not.toHaveBeenCalled();
    expect(ensureB).toHaveBeenCalledTimes(1);
    expect(ensureB).toHaveBeenCalledWith([CONTACT_OF_B], expect.anything());
  });

  it('a fetch that was waiting returns nothing and asks the next account for nothing', async () => {
    const finishRead = await whileTheMirrorIsBeingRead();
    layer();
    const fetching = fetchProfilesViaFacade([CONTACT_OF_A]);

    const loadB = jest.spyOn(switchToAccountB(), 'loadProfiles');
    await finishRead();
    jest.advanceTimersByTime(2_000);

    await expect(fetching).resolves.toEqual({});
    expect(loadB).not.toHaveBeenCalled();
  });
});

describe('events the app read itself, verified across an account switch', () => {
  const contact = person(11);
  const event = kind0(contact, { name: 'dana', lud16: 'dana@pay.example' }, 1_700_000_000);

  it('are cached for the account that read them', async () => {
    const layerA = layer();
    await ingestProfileEvents([event], [contact.pubkey]);
    expect(layerA.cache.profiles.peek(contact.pubkey)).toMatchObject({ name: 'dana' });
  });

  it('are not written into the next account when it changed during the checks', async () => {
    layer();
    const ingesting = ingestProfileEvents([event], [contact.pubkey]);
    const layerB = switchToAccountB();
    jest.advanceTimersByTime(1_000);
    const standing = await ingesting;

    // The caller still gets what it read: a name to show for this one send.
    expect(standing.profiles[contact.pubkey]).toMatchObject({ name: 'dana' });
    expect(layerB.cache.profiles.peek(contact.pubkey)).toBeUndefined();
  });
});

describe('the recipient lookup on Send, read from relays across an account switch', () => {
  const contact = person(12);
  const event = kind0(contact, { name: 'erin', lud16: 'erin@pay.example' }, 1_700_000_000);
  /** One relay whose answer is released by the test, as a slow relay's is. */
  function slowRelay(events = [event]) {
    let answer!: () => void;
    const client = {
      relayUrls: () => ['wss://relay.example/'],
      queryRelay: () =>
        new Promise((resolve) => {
          answer = () => resolve({ events, eose: true });
        }),
    } as unknown as NostrClient;
    return { client, answer: () => answer() };
  }

  it('is shown and cached for the account that started it', async () => {
    const layerA = layer();
    const relay = slowRelay();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey);
    relay.answer();
    await expect(looking).resolves.toMatchObject({ displayName: 'erin' });
    expect(layerA.cache.profiles.peek(contact.pubkey)).toMatchObject({ name: 'erin' });
  });

  it('started under one account and answered under the next: nothing is returned or cached', async () => {
    layer();
    const relay = slowRelay();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey);
    const layerB = switchToAccountB();
    relay.answer();
    await expect(looking).resolves.toBeNull();
    // Later still, with account B's layer the current one throughout the checks.
    await settle();
    expect(layerB.cache.profiles.peek(contact.pubkey)).toBeUndefined();
  });

  it('aborted while the relays were being read: events already collected are not used', async () => {
    const layerA = layer();
    const relay = slowRelay();
    const abort = new AbortController();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey, abort.signal);
    abort.abort();
    relay.answer();
    await expect(looking).resolves.toBeNull();
    expect(layerA.cache.profiles.peek(contact.pubkey)).toBeUndefined();
  });

  it('with every profile tier switched off there is no layer to tell accounts apart: a switch still drops it', async () => {
    mockRelayTier = { enabled: false, relays: [] };
    expect(buildNostrDataLayer()).toBeNull();
    const relay = slowRelay();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey);
    mockOwnProfile = { pubkey: ACCOUNT_B };
    expect(buildNostrDataLayer()).toBeNull();
    relay.answer();
    await expect(looking).resolves.toBeNull();
  });

  it('the same account with its layer rebuilt mid-read (a tier toggle): the result is kept and cached', async () => {
    const before = layer();
    const relay = slowRelay();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey);
    mockRelayTier = { enabled: true, relays: ['wss://other.invalid'] };
    const rebuilt = layer();
    expect(rebuilt).not.toBe(before);
    relay.answer();
    await expect(looking).resolves.toMatchObject({ displayName: 'erin' });
    expect(rebuilt.cache.profiles.peek(contact.pubkey)).toMatchObject({ name: 'erin' });
  });

  it('aborted while the signatures were being checked: nothing is cached and nothing returned', async () => {
    const layerA = layer();
    // More events than one chunk of checks, so the verifier stands aside midway.
    const many = Array.from({ length: 9 }, (_, index) =>
      kind0(contact, { name: `erin-${index}` }, 1_700_000_000 + index)
    );
    const relay = slowRelay(many);
    const abort = new AbortController();
    const looking = resolveRecipientProfileFromRelays(relay.client, contact.pubkey, abort.signal);
    relay.answer();
    await settle();
    abort.abort();
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(10);
      await settle();
    }
    await expect(looking).resolves.toBeNull();
    expect(layerA.cache.profiles.peek(contact.pubkey)).toBeUndefined();
  });
});
