/**
 * @jest-environment node
 */
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { useAiProviderDirectoryStore } from '@/shared/stores/profile/aiProviderDirectoryStore';

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

it('keeps a saved directory, apart from a row it cannot read', () => {
  const entry = persistRegistry.find((store) => store.name === 'ai-provider-directory-store')!;
  const kept = { baseUrl: 'https://a.example', mints: [], status: 'online', followers: 0 };
  const saved = { providers: [kept, { mints: [] }], fetchedAt: 1 };
  expect(entry.schema.parse(saved)).toEqual({ providers: [kept], fetchedAt: 1 });
  expect(useAiProviderDirectoryStore.getState()).toEqual({ providers: [], fetchedAt: null });
});
