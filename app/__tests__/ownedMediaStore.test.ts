/**
 * ownedMediaStore: durable upsert (merge note ids, never downgrade a deleted
 * blob).
 */
import { useOwnedMediaStore } from '@/shared/stores/profile/ownedMediaStore';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

const SHA = 'a'.repeat(64);
const HOST = 'https://b';
const blob = { sha256: SHA, url: `${HOST}/${SHA}`, host: HOST };

/** The single entry for the canonical test blob. */
const entry = () => useOwnedMediaStore.getState().byBlob[`${HOST}|${SHA}`];

beforeEach(() => useOwnedMediaStore.setState({ byBlob: {} }));

describe('ownedMediaStore', () => {
  it('records new blobs as live and merges sourceNoteIds on re-record', () => {
    const s = useOwnedMediaStore.getState();
    s.recordBlobs([blob], 'note1');
    expect(entry()?.deleteState).toBe('live');
    expect(entry()?.purpose).toBe('post');
    expect(entry()?.sourceNoteIds).toEqual(['note1']);

    s.recordBlobs([blob], 'note2');
    expect(entry()?.sourceNoteIds).toEqual(['note1', 'note2']);
  });

  it('never downgrades a deleted blob back to live on re-record', () => {
    useOwnedMediaStore.getState().recordBlobs([blob], 'note1');
    const key = `${HOST}|${SHA}`;
    useOwnedMediaStore.setState((state) => ({
      byBlob: { [key]: { ...state.byBlob[key], deleteState: 'deleted' } },
    }));
    useOwnedMediaStore.getState().recordBlobs([blob], 'note2');
    expect(entry()?.deleteState).toBe('deleted');
  });

  it('keeps an entry per host for the same file', () => {
    const on = (host: string) => ({ sha256: SHA, url: `${host}/${SHA}`, host });
    useOwnedMediaStore.getState().recordBlobs([on('https://a')]);
    useOwnedMediaStore.getState().recordBlobs([on(HOST)]);
    const { byBlob } = useOwnedMediaStore.getState();
    expect(Object.keys(byBlob).sort()).toEqual([`https://a|${SHA}`, `${HOST}|${SHA}`]);
    expect(byBlob[`https://a|${SHA}`]?.url).toBe(`https://a/${SHA}`);
  });
});

describe('owned media purpose persistence', () => {
  it('records profile pictures explicitly', () => {
    useOwnedMediaStore.getState().recordBlobs([blob], undefined, 'avatar');
    expect(entry()?.purpose).toBe('avatar');
    expect(entry()?.sourceNoteIds).toEqual([]);
  });

  it.each([undefined, 'future-purpose'])('keeps the entry with purpose %s', (purpose) => {
    useOwnedMediaStore.getState().recordBlobs([blob], 'note1');
    const original = entry()!;
    const persisted = JSON.parse(
      JSON.stringify({
        byBlob: { [`${HOST}|${SHA}`]: { ...original, purpose } },
      })
    );
    const merge = useOwnedMediaStore.persist.getOptions().merge!;
    const hydrated = merge(persisted, { ...useOwnedMediaStore.getState(), byBlob: {} });
    expect(hydrated.byBlob[`${HOST}|${SHA}`]).toEqual({ ...original, purpose: undefined });
    expect(JSON.parse(JSON.stringify(hydrated.byBlob[`${HOST}|${SHA}`]))).not.toHaveProperty(
      'purpose'
    );
  });

  it.each(['avatar', 'post'] as const)(
    'round-trips %s through the registered projection',
    (purpose) => {
      useOwnedMediaStore.getState().recordBlobs([blob], 'note1', purpose);
      const registration = persistRegistry.find((item) => item.name === 'owned-media-store')!;
      const projected = useOwnedMediaStore.persist.getOptions().partialize!(
        useOwnedMediaStore.getState()
      );
      const result = registration.schema.parse(JSON.parse(JSON.stringify(projected)));
      expect(result).toEqual(projected);
    }
  );
});
