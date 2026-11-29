import { useDmLastMessageStore } from '@/shared/stores/profile/dmLastMessageStore';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const peer = (index: number) => index.toString(16).padStart(64, '0');
const entry = { protocol: 'nip17' as const, atSeconds: 100, isOwn: false };
const schema = persistRegistry.find((item) => item.name === 'dm-last-message-store')!.schema;

beforeEach(async () => {
  await useDmLastMessageStore.persist.rehydrate();
  useDmLastMessageStore.setState({ byPeer: {} });
});

it.each([{}, { byPeer: null }, { byPeer: 'invalid' }])(
  'tolerates missing or malformed collections: %j',
  (stored) => {
    expect(schema.parse(stored)).toEqual({ byPeer: {} });
  }
);

it('drops invalid keys, timestamps and future protocols without losing valid peers', () => {
  expect(
    schema.parse({
      byPeer: {
        [peer(1)]: entry,
        [peer(2)]: { ...entry, protocol: 'future-transport' },
        [peer(3)]: { ...entry, atSeconds: -1 },
        invalid: entry,
      },
    })
  ).toEqual({ byPeer: { [peer(1)]: entry } });
});

it('bounds hydration and round-trips populated data without actions', () => {
  const byPeer = Object.fromEntries(
    Array.from({ length: 501 }, (_, index) => [peer(index), { ...entry, atSeconds: index }])
  );
  const parsed = schema.parse({ byPeer }) as { byPeer: typeof byPeer };
  expect(Object.keys(parsed.byPeer)).toHaveLength(500);
  expect(parsed.byPeer[peer(0)]).toBeUndefined();
  useDmLastMessageStore.setState({ byPeer: { [peer(1)]: entry } });
  const options = useDmLastMessageStore.persist.getOptions();
  const stored = JSON.parse(JSON.stringify(options.partialize!(useDmLastMessageStore.getState())));
  expect(stored).toEqual({ byPeer: { [peer(1)]: entry } });
  expect(schema.parse(stored)).toEqual(stored);
});
