/** @jest-environment node */
import { z } from 'zod';
import { create } from 'zustand';
import { persist, type StateStorage } from 'zustand/middleware';

import {
  blockProfilePersistWrites,
  unblockProfilePersistWrites,
} from '@/shared/lib/persist/profileWriteBarrier';
import { storeLog } from '@/shared/lib/logger';
import { persistConfig } from '@/shared/lib/persist/persistConfig';

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

/**
 * A store that cannot load its blob runs on defaults, and its next write used
 * to replace the blob. These hold the two rules that stop that: a blob that
 * was read is copied aside before it is overwritten, and a blob that could not
 * be read is never overwritten. There are two places for a copy, neither ever
 * replaced; a third different blob is not overwritten at all.
 */
type Disk = Map<string, string>;
const NAME = 'guard-test-store';
const SIDE = `${NAME}:unreadable`;
const SIDE_2 = `${NAME}:unreadable:2`;

function memoryStorage(disk: Disk, overrides: Partial<StateStorage> = {}): StateStorage {
  return {
    getItem: async (key) => disk.get(key) ?? null,
    setItem: async (key, value) => void disk.set(key, value),
    removeItem: async (key) => void disk.delete(key),
    ...overrides,
  };
}

interface State {
  count: number;
  bump: () => void;
}

let serial = 0;
/** Build the store and wait for its hydration to settle. */
async function mount(
  storage: StateStorage,
  options: {
    name?: string;
    version?: number;
    migrate?: (state: unknown, version: number) => { count: number };
    preserveUnreadable?: boolean;
  } = {}
) {
  serial += 1;
  const store = create<State>()(
    persist(
      (set) => ({ count: 0, bump: () => set((state) => ({ count: state.count + 1 })) }),
      persistConfig<State, { count: number }>({
        name: NAME,
        // The registry is keyed by name; each mount needs its own entry.
        logKey: `guard_test_${serial}`,
        storage,
        schema: z.object({ count: z.number().int() }),
        partialize: (state) => ({ count: state.count }),
        ...options,
      })
    )
  );
  await settle();
  return store;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
const blob = (state: unknown, version = 1) => JSON.stringify({ state, version });

it('saves normally when the blob loads', async () => {
  const disk: Disk = new Map([[NAME, blob({ count: 4 })]]);
  const store = await mount(memoryStorage(disk));

  expect(store.getState().count).toBe(4);
  store.getState().bump();
  await settle();

  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(5);
  expect(disk.has(SIDE)).toBe(false);
});

it('saves normally on a fresh install', async () => {
  const disk: Disk = new Map();
  const store = await mount(memoryStorage(disk));

  store.getState().bump();
  await settle();

  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
  expect(disk.has(SIDE)).toBe(false);
});

it('copies a blob the schema rejects before overwriting it', async () => {
  const original = blob({ count: 'seven', somethingNewer: true });
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(memoryStorage(disk));

  expect(store.getState().count).toBe(0);
  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
});

it('copies a blob that is not JSON', async () => {
  const disk: Disk = new Map([[NAME, '{"state":{"count":3'] as [string, string]]);
  const store = await mount(memoryStorage(disk));

  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe('{"state":{"count":3');
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
});

it.each([
  ['a string', '"seven"'],
  ['a number', '7'],
  ['false', 'false'],
])('copies a blob whose state is %s before overwriting it', async (_kind, state) => {
  const original = `{"state":${state},"version":1}`;
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(memoryStorage(disk));

  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
});

// Zustand hands these to merge as "nothing saved", the same as a missing row.
it.each([
  ['a null state', '{"state":null,"version":1}'],
  ['no state', '{"version":1}'],
  ['null', 'null'],
  ['not an envelope', '7'],
  ['a null state at an older version', '{"state":null,"version":0}'],
])('copies a saved row with %s before overwriting it', async (_kind, original) => {
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(memoryStorage(disk));

  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
});

describe('a write while the first read is still under way', () => {
  /** Storage whose read of the store's blob waits until `answer` is called. */
  function slowRead(disk: Disk) {
    let answer: (read: () => string | null) => void = () => undefined;
    const storage = memoryStorage(disk, {
      getItem: (key) =>
        key === NAME
          ? new Promise<string | null>((resolve, reject) => {
              answer = (read) => {
                try {
                  resolve(read());
                } catch (error) {
                  reject(error);
                }
              };
            })
          : Promise.resolve(disk.get(key) ?? null),
    });
    return { storage, answer: (read: () => string | null) => answer(read) };
  }

  it('does not replace a blob whose read then fails', async () => {
    const original = blob({ count: 9 });
    const disk: Disk = new Map([[NAME, original]]);
    const { storage, answer } = slowRead(disk);
    const store = await mount(storage);

    store.getState().bump();
    await settle();
    answer(() => {
      throw new Error('row too big');
    });
    await settle();

    expect(disk.get(NAME)).toBe(original);
  });

  it('does not replace an unreadable blob before it is copied aside', async () => {
    const original = '{"state":{"count":3';
    const disk: Disk = new Map([[NAME, original]]);
    const { storage, answer } = slowRead(disk);
    const store = await mount(storage);

    store.getState().bump();
    await settle();
    answer(() => original);
    await settle();

    // The app could be closed here: the blob is still on disk.
    expect(disk.get(NAME)).toBe(original);
    store.getState().bump();
    await settle();
    expect(disk.get(SIDE)).toBe(original);
  });

  it('saves normally once a good blob has loaded', async () => {
    const disk: Disk = new Map([[NAME, blob({ count: 4 })]]);
    const { storage, answer } = slowRead(disk);
    const store = await mount(storage);

    store.getState().bump();
    await settle();
    answer(() => blob({ count: 4 }));
    await settle();
    expect(store.getState().count).toBe(4);
    expect(JSON.parse(disk.get(NAME)!).state.count).toBe(4);

    store.getState().bump();
    await settle();
    expect(JSON.parse(disk.get(NAME)!).state.count).toBe(5);
  });
});

it('copies the original bytes when migrate throws', async () => {
  const original = blob({ legacy: 12 }, 1);
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(memoryStorage(disk), {
    version: 2,
    migrate: () => {
      throw new Error('cannot migrate');
    },
  });

  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
});

it('copies the original bytes, not the migrated ones, when the migrated blob is rejected', async () => {
  // Zustand persists straight after a migration. That write used to replace
  // the old blob with defaults before anything else could run.
  const original = blob({ legacy: 12 }, 1);
  const disk: Disk = new Map([[NAME, original]]);
  await mount(memoryStorage(disk), {
    version: 2,
    migrate: () => ({ count: 'not a number' }) as unknown as { count: number },
  });

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(0);
});

describe('a blob rejected while an earlier copy is still set aside', () => {
  const FIRST = 'the first unreadable blob';

  it('keeps both: the first copy untouched, the new blob at the second key', async () => {
    const second = blob({ count: 'second failure' });
    const disk: Disk = new Map([
      [NAME, second],
      [SIDE, FIRST],
    ]);
    const store = await mount(memoryStorage(disk));

    store.getState().bump();
    await settle();

    expect(disk.get(SIDE)).toBe(FIRST);
    expect(disk.get(SIDE_2)).toBe(second);
    expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
  });

  it('refuses the save when both copies hold other bytes', async () => {
    const third = blob({ count: 'third failure' });
    const disk: Disk = new Map([
      [NAME, third],
      [SIDE, FIRST],
      [SIDE_2, 'the second unreadable blob'],
    ]);
    const store = await mount(memoryStorage(disk));
    jest.mocked(storeLog.warn).mockClear();

    store.getState().bump();
    store.getState().bump();
    await settle();

    // Nothing on disk moved: three blobs, none of them written over.
    expect(disk.get(NAME)).toBe(third);
    expect(disk.get(SIDE)).toBe(FIRST);
    expect(disk.get(SIDE_2)).toBe('the second unreadable blob');
    const refusals = jest
      .mocked(storeLog.warn)
      .mock.calls.filter(([event]) => String(event).endsWith('.write_refused'));
    expect(refusals).toEqual([[expect.any(String), { reason: 'copies_taken' }]]);
  });

  it.each([
    ['the first copy', SIDE],
    ['the second copy', SIDE_2],
  ])('saves, and uses no other key, when %s already holds these bytes', async (_which, key) => {
    const rejected = blob({ count: 'seen before' });
    const disk: Disk = new Map([
      [NAME, rejected],
      [key, rejected],
    ]);
    const store = await mount(memoryStorage(disk));

    store.getState().bump();
    await settle();

    expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
    expect([...disk.keys()].sort()).toEqual([NAME, key].sort());
  });

  it('refuses the overwrite when the second copy is dropped without an error', async () => {
    const second = blob({ count: 'second failure' });
    const disk: Disk = new Map([
      [NAME, second],
      [SIDE, FIRST],
    ]);
    const store = await mount(
      memoryStorage(disk, {
        setItem: async (key, value) => {
          if (key !== SIDE_2) disk.set(key, value);
        },
      })
    );

    store.getState().bump();
    await settle();

    expect(disk.get(NAME)).toBe(second);
    expect(disk.get(SIDE)).toBe(FIRST);
  });
});

it('never overwrites a blob it could not read', async () => {
  const original = blob({ count: 9 });
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(
    memoryStorage(disk, {
      getItem: async () => {
        throw new Error('row too big');
      },
    })
  );

  store.getState().bump();
  store.getState().bump();
  await settle();

  // In memory the store works; on disk nothing was replaced.
  expect(store.getState().count).toBe(2);
  expect(disk.get(NAME)).toBe(original);
  expect(disk.has(SIDE)).toBe(false);
});

it('refuses the overwrite when the copy cannot be written', async () => {
  const original = blob({ count: 'seven' });
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(
    memoryStorage(disk, {
      setItem: async (key, value) => {
        if (key === SIDE) throw new Error('disk full');
        disk.set(key, value);
      },
    })
  );

  store.getState().bump();
  await settle();

  expect(disk.get(NAME)).toBe(original);
});

it('refuses the overwrite when the copy is dropped without an error', async () => {
  // The profile write barrier resolves without writing.
  const original = blob({ count: 'seven' });
  const disk: Disk = new Map([[NAME, original]]);
  const store = await mount(
    memoryStorage(disk, {
      setItem: async (key, value) => {
        if (key !== SIDE) disk.set(key, value);
      },
    })
  );

  store.getState().bump();
  await settle();

  expect(disk.get(NAME)).toBe(original);
});

it('tries the copy again on the next write, then saves', async () => {
  // A copy dropped once (the write barrier during a switch, a passing storage
  // error) must not leave the store unable to save for the rest of the session.
  const original = blob({ count: 'seven' });
  const disk: Disk = new Map([[NAME, original]]);
  let blocked = true;
  const store = await mount(
    memoryStorage(disk, {
      setItem: async (key, value) => {
        if (!blocked) disk.set(key, value);
      },
    })
  );
  store.getState().bump();
  await settle();
  expect(disk.get(NAME)).toBe(original);

  blocked = false;
  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(2);
});

it('writes again once a later load succeeds', async () => {
  const disk: Disk = new Map([[NAME, blob({ count: 9 })]]);
  let failing = true;
  const store = await mount(
    memoryStorage(disk, {
      getItem: async (key) => {
        if (failing) throw new Error('storage unavailable');
        return disk.get(key) ?? null;
      },
    })
  );
  store.getState().bump();
  await settle();
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(9);

  failing = false;
  await store.persist.rehydrate();
  await settle();
  expect(store.getState().count).toBe(9);
  store.getState().bump();
  await settle();

  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(10);
});

it('leaves a store that opted out exactly as before', async () => {
  const disk: Disk = new Map([[NAME, blob({ count: 'seven' })]]);
  const store = await mount(memoryStorage(disk), { preserveUnreadable: false });

  store.getState().bump();
  await settle();

  expect(disk.has(SIDE)).toBe(false);
  expect(JSON.parse(disk.get(NAME)!).state.count).toBe(1);
});

it('logs a save that storage rejects, once, and still reports the failure', async () => {
  // On Android a full database fails every save. Ordinary saves ignore the
  // result, so the log is the only trace; callers that await a save (recovery,
  // the save after a migration) still need it to throw.
  const disk: Disk = new Map();
  let full = false;
  const store = await mount(
    memoryStorage(disk, {
      setItem: async (key, value) => {
        if (full) throw new Error('database or disk is full');
        disk.set(key, value);
      },
    })
  );
  full = true;
  jest.mocked(storeLog.error).mockClear();
  const storage = store.persist.getOptions().storage!;
  const value = { state: { count: 1 }, version: 1 };

  await expect(storage.setItem(NAME, value)).rejects.toThrow('database or disk is full');
  await expect(storage.setItem(NAME, value)).rejects.toThrow('database or disk is full');

  const failures = jest
    .mocked(storeLog.error)
    .mock.calls.filter(([event]) => String(event).endsWith('.save_failed'));
  expect(failures).toHaveLength(1);
});

it('keeps the fields that parse and still copies the original aside', async () => {
  interface Prefs {
    count: number;
    label: string;
    bump: () => void;
  }
  const original = blob({ count: 'seven', label: 'kept' });
  const disk: Disk = new Map([[NAME, original]]);
  serial += 1;
  const store = create<Prefs>()(
    persist(
      (set) => ({
        count: 0,
        label: 'default',
        bump: () => set((state) => ({ count: state.count + 1 })),
      }),
      persistConfig<Prefs, { count: number; label: string }>({
        name: NAME,
        logKey: `guard_test_${serial}`,
        storage: memoryStorage(disk),
        schema: z.object({ count: z.number().int().default(0), label: z.string() }),
        partialize: (state) => ({ count: state.count, label: state.label }),
        independentFields: true,
      })
    )
  );
  await settle();

  // The readable field survived; the unreadable one is on its default.
  expect(store.getState()).toMatchObject({ count: 0, label: 'kept' });

  store.getState().bump();
  await settle();

  expect(disk.get(SIDE)).toBe(original);
  expect(JSON.parse(disk.get(NAME)!).state).toEqual({ count: 1, label: 'kept' });
});

it('drains a delayed side-copy read before the active owner changes', async () => {
  const name = 'nut-drop-redeem-queue';
  const side = name + ':unreadable';
  const old = blob({ count: 'rejected' });
  const next = blob({ count: 42 });
  const disk = new Map([
    [name + ':A', old],
    [side + ':A', 'occupied'],
    [name + ':B', next],
  ]);
  let owner = 'A';
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const store = await mount(
    memoryStorage(disk, {
      getItem: async (key) => {
        const value = disk.get(key + ':' + owner) ?? null;
        if (key === side && owner === 'A') await paused;
        return value;
      },
      setItem: async (key, value) => void disk.set(key + ':' + owner, value),
    }),
    { name }
  );
  store.getState().bump();
  await settle();
  const switching = blockProfilePersistWrites().then(async () => {
    owner = 'B';
    unblockProfilePersistWrites();
    await store.persist.rehydrate();
  });
  try {
    await settle();
    expect(owner).toBe('A');
  } finally {
    resume();
    await switching;
    await settle();
  }
  expect(Object.fromEntries(disk)).toEqual({
    [name + ':A']: blob({ count: 1 }),
    [side + ':A']: 'occupied',
    [side + ':2:A']: old,
    [name + ':B']: next,
  });
});
