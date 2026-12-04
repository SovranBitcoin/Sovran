import { storeLog } from '@/shared/lib/logger';
import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import { runDataMigrations } from '@/shared/lib/migrations/dataMigrations';
import { useDataMigrationStore } from '@/shared/stores/profile/dataMigrationStore';
import { useTransactionAnnotationStore } from '@/shared/stores/profile/transactionAnnotationStore';
import { useScanHistoryStore } from '@/shared/stores/profile/scanHistoryStore';
import { useTransactionDistributionStore } from '@/shared/stores/profile/transactionDistributionStore';
import { useTransactionLocationStore } from '@/shared/stores/profile/transactionLocationStore';
import { useSwapTransactionsStore } from '@/shared/stores/profile/swapTransactionsStore';

let mockActivePubkey = 'profile-a';
jest.mock('@/shared/stores/global/profileStore', () => {
  const useProfileStore = {
    getState: () => ({ getActiveProfile: () => ({ pubkey: mockActivePubkey }) }),
  };
  return {
    useProfileStore,
    ...jest
      .requireActual<typeof import('./helpers/profileStoreMock')>('./helpers/profileStoreMock')
      .activeAccountReaders(() => useProfileStore.getState()),
  };
});

/** What the stores have saved. Writes go through `mockWrite`, which a test can make fail. */
const mockDisk = new Map<string, string>();
const mockSave = async (name: string, value: string): Promise<void> => {
  mockDisk.set(name, value);
};
const mockWrite = jest.fn(mockSave);

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async (name: string) => mockDisk.get(name) ?? null,
    setItem: (name: string, value: string) => mockWrite(name, value),
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { warn: jest.fn() },
  redactError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

/** The level of a profile every step has run for. */
const LATEST = 2;

const stores = [
  useDataMigrationStore,
  useTransactionAnnotationStore,
  useScanHistoryStore,
  useTransactionDistributionStore,
  useTransactionLocationStore,
  useSwapTransactionsStore,
];

/** Every store empty and loaded, with the profile at `level`. */
async function startAt(level: number) {
  mockActivePubkey = 'profile-a';
  mockDisk.clear();
  mockWrite.mockReset().mockImplementation(mockSave);
  jest.mocked(storeLog.warn).mockClear();
  await Promise.all(stores.map((store) => store.persist.rehydrate()));
  useDataMigrationStore.setState({ level });
  useTransactionAnnotationStore.setState({ annotations: {} });
  useScanHistoryStore.setState({ entries: [] });
  useTransactionDistributionStore.setState({ distributions: {} });
  useTransactionLocationStore.setState({ locations: {} });
  useSwapTransactionsStore.setState({ groups: {}, quoteIdToGroup: {} });
}

describe('v0.1.0 transaction side-data migration', () => {
  beforeEach(() => startAt(0));

  afterEach(() => jest.restoreAllMocks());

  it('imports all four released side-data stores into annotation keys', async () => {
    useScanHistoryStore.setState({
      entries: [
        {
          id: 'scan-1',
          raw: 'lnbc1fixture',
          type: 'lightning',
          source: 'qr',
          scannedAt: 1,
          transactionId: 'tx-1',
          container: 'lightning',
          optionKinds: ['lightningInvoice'],
          inputType: 'payment',
        },
      ],
    });
    useTransactionDistributionStore.setState({
      distributions: { 'quote-1': { source: 'copy', recordedAt: 1 } },
    });
    useTransactionLocationStore.setState({
      locations: { 'tx-1': { latitude: 0, longitude: 0, createdAt: 1 } },
    });
    useSwapTransactionsStore.setState({
      quoteIdToGroup: { 'quote-1': { groupId: 'swap-1', legId: 'leg-1', kind: 'mint' } },
    });

    await runDataMigrations();

    expect(jest.mocked(storeLog.warn).mock.calls).toEqual([]);
    expect(useTransactionAnnotationStore.getState().annotations).toEqual({
      'id:tx-1': {
        scanMethod: 'qr',
        scanRaw: 'lnbc1fixture',
        scanContainer: 'lightning',
        scanOptionKinds: '["lightningInvoice"]',
        scanInputType: 'payment',
        geoLat: '0',
        geoLng: '0',
      },
      'quote:quote-1': { distributionSource: 'copy', swapGroupId: 'swap-1', swapRole: 'mint' },
      'id:quote-1': { distributionSource: 'copy' },
    });
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });

  // Releases before 0.1.3 saved a scan of any length. The annotation read
  // schema refuses a value over 16,384 characters, which costs the whole record.
  it("keeps an imported transaction's scan and location when its old scan was 20,000 characters", async () => {
    const raw = `creqA${'x'.repeat(20_000)}`;
    useScanHistoryStore.setState({
      entries: [
        {
          id: 'scan-1',
          raw,
          type: 'paymentRequest',
          source: 'paste',
          scannedAt: 1,
          transactionId: 'tx-1',
        },
      ],
    });
    useTransactionLocationStore.setState({
      locations: { 'tx-1': { latitude: 51.5, longitude: -0.12, createdAt: 1 } },
    });

    await runDataMigrations();

    const schema = persistRegistry.find(
      (entry) => entry.name === 'transaction-annotation-store'
    )?.schema;
    const reread = schema?.parse(
      JSON.parse(
        JSON.stringify({ annotations: useTransactionAnnotationStore.getState().annotations })
      )
    ) as { annotations: Record<string, Record<string, string>> };
    expect(reread.annotations['id:tx-1']).toEqual({
      scanMethod: 'paste',
      geoLat: '51.5',
      geoLng: '-0.12',
    });
    // The old scan history itself is left as it is.
    expect(useScanHistoryStore.getState().entries[0]?.raw).toBe(raw);
  });

  it('fills missing fields without overwriting annotations already recorded by the current app', async () => {
    useTransactionDistributionStore.setState({
      distributions: { 'quote-1': { source: 'displayed', recordedAt: 1 } },
    });
    useTransactionAnnotationStore.setState({
      annotations: {
        'quote:quote-1': { distributionSource: 'airdrop', counterpartyPubkey: 'fixture' },
      },
    });
    await runDataMigrations();
    expect(useTransactionAnnotationStore.getState().annotations['quote:quote-1']).toEqual({
      distributionSource: 'airdrop',
      counterpartyPubkey: 'fixture',
    });
    expect(useTransactionAnnotationStore.getState().annotations['id:quote-1']).toEqual({
      distributionSource: 'displayed',
    });
  });

  it('retries a failed real import instead of marking it complete', async () => {
    const read = jest.spyOn(useScanHistoryStore, 'getState').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    await runDataMigrations();
    expect(useDataMigrationStore.getState().level).toBe(0);
    read.mockRestore();
    await runDataMigrations();
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });

  it('does not reread old stores after completing the import', async () => {
    await runDataMigrations();
    const read = jest.spyOn(useScanHistoryStore, 'getState');
    await runDataMigrations();
    expect(read).not.toHaveBeenCalled();
  });
  it('waits for durable annotations before writing the completion level', async () => {
    let finishWrite: () => void = () => {
      throw new Error('write not started');
    };
    const pendingWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    let started: () => void = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockWrite.mockImplementationOnce(() => {
      started();
      return pendingWrite;
    });
    const migration = runDataMigrations();
    await writeStarted;
    // Let the runner finish if it incorrectly skips awaiting the pending write.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(useDataMigrationStore.getState().level).toBe(0);
    finishWrite();
    await migration;
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });

  it('does not checkpoint another profile after a delayed annotation write', async () => {
    let finishWrite = () => {};
    let started = () => {};
    const pendingWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const writeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockWrite.mockClear().mockImplementationOnce(() => {
      started();
      return pendingWrite;
    });
    const migration = runDataMigrations();
    await writeStarted;
    mockActivePubkey = 'profile-b';
    finishWrite();
    await migration;
    expect(useDataMigrationStore.getState().level).toBe(0);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('leaves the migration pending when its annotation write rejects', async () => {
    mockWrite.mockRejectedValueOnce(new Error('disk full'));
    await runDataMigrations();
    expect(useDataMigrationStore.getState().level).toBe(0);
    await runDataMigrations();
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });
});

/**
 * Releases 0.1.0 to 0.1.3 saved the text of every scan, a scanned private key
 * included, in scan history and in the annotation store. The second step
 * blanks that text once per profile and keeps everything else.
 */
describe('blanking private-key text that older releases saved', () => {
  // Made-up values in the shape of the real things.
  const NSEC = `nsec1${'q'.repeat(58)}`;
  const BUNKER = `bunker://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=fixture`;
  const PAIRING = `nostrconnect://${'b'.repeat(64)}?relay=wss://relay.example&secret=fixture`;
  const TOKEN = 'cashuBfixtureunclaimedtoken';
  const INVOICE = 'lnbc1fixtureinvoice';
  const KEY_TEXT = /nsec1|bunker:|nostrconnect:/i;

  const scan = (id: string, raw: string, extra: Record<string, unknown> = {}) => ({
    id,
    raw,
    type: 'unknown' as const,
    source: 'qr' as const,
    scannedAt: 1,
    ...extra,
  });
  /** A profile that finished the import on an older release. */
  const seed = (
    entries: ReturnType<typeof scan>[],
    annotations: Record<string, Record<string, string>> = {}
  ) => {
    useScanHistoryStore.setState({ entries });
    useTransactionAnnotationStore.setState({ annotations });
  };
  const savedText = () => [...mockDisk.values()].join('\n');

  beforeEach(() => startAt(1));
  afterEach(() => jest.restoreAllMocks());

  it('blanks the key text in scan history and keeps the rest of each entry', async () => {
    seed([
      // 0.0.52 to 0.1.1 saved the text twice, under `raw` and `processed`.
      scan('scan-1', NSEC, { processed: NSEC, source: 'paste' }),
      scan('scan-2', `nostr:${NSEC}`, { scannedAt: 2 }),
      scan('scan-3', BUNKER, { scannedAt: 3, inputType: 'bunker' }),
      scan('scan-4', encodeURIComponent(PAIRING), { scannedAt: 4, source: 'deeplink' }),
      scan('scan-5', INVOICE, { type: 'lightning', scannedAt: 5, transactionId: 'tx-5' }),
    ]);

    await runDataMigrations();

    expect(jest.mocked(storeLog.warn).mock.calls).toEqual([]);
    expect(useScanHistoryStore.getState().entries).toEqual([
      scan('scan-1', '', { processed: '', source: 'paste' }),
      scan('scan-2', '', { scannedAt: 2 }),
      scan('scan-3', '', { scannedAt: 3, inputType: 'bunker' }),
      scan('scan-4', '', { scannedAt: 4, source: 'deeplink' }),
      scan('scan-5', INVOICE, { type: 'lightning', scannedAt: 5, transactionId: 'tx-5' }),
    ]);
    expect(savedText()).not.toMatch(KEY_TEXT);
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });

  it('preserves a legacy token and fields filtered out of memory when scrubbing the disk row', async () => {
    const name = 'transaction-annotation-store';
    const token = 'raw:cashuB' + 'a'.repeat(400);
    const envelope = {
      version: 1,
      extra: 'retained',
      state: {
        annotations: {
          [token]: { scanRaw: token.slice(4) },
          'id:legacy': { unknown: [4, 8] },
          'id:pairing': { scanRaw: PAIRING, scanMethod: 'qr' },
        },
      },
    };
    mockDisk.set(name, JSON.stringify(envelope));
    await useTransactionAnnotationStore.persist.rehydrate();
    expect(useTransactionAnnotationStore.getState().annotations[token]).toEqual(
      envelope.state.annotations[token]
    );
    expect(useTransactionAnnotationStore.getState().annotations['id:legacy']).toBeUndefined();
    await runDataMigrations();
    expect(JSON.parse(mockDisk.get(name)!)).toEqual({
      ...envelope,
      state: {
        annotations: {
          ...envelope.state.annotations,
          'id:pairing': { scanMethod: 'qr' },
        },
      },
    });
  });

  it('keeps a rejected scan row protected through cleanup verification and an ordinary save', async () => {
    const name = 'scan-history-store';
    const rejected = JSON.stringify({ state: { entries: 'unknown shape' }, version: 1 });
    mockDisk.set(name, rejected);
    mockDisk.set(name + ':unreadable', 'occupied');
    mockDisk.set(name + ':unreadable:2', 'occupied too');
    await useScanHistoryStore.persist.rehydrate();
    await runDataMigrations();
    await useScanHistoryStore.setState({ entries: [] });
    expect(mockDisk.get(name)).toBe(rejected);
  });

  it('blanks the key text in annotations and keeps the rest of each record', async () => {
    const hashed = `raw:${'c'.repeat(64)}`;
    seed([], {
      [hashed]: { scanMethod: 'qr', scanRaw: NSEC, scanInputType: 'nsec' },
      'id:tx-9': { scanMethod: 'paste', scanRaw: BUNKER, geoLat: '51.5' },
      'id:tx-5': { scanMethod: 'qr', scanRaw: INVOICE },
    });

    await runDataMigrations();

    expect(useTransactionAnnotationStore.getState().annotations).toEqual({
      [hashed]: { scanMethod: 'qr', scanInputType: 'nsec' },
      'id:tx-9': { scanMethod: 'paste', geoLat: '51.5' },
      'id:tx-5': { scanMethod: 'qr', scanRaw: INVOICE },
    });
    expect(savedText()).not.toMatch(KEY_TEXT);
  });

  it('moves a record that 0.1.1 saved under the key text itself to the hash of that text', async () => {
    // 0.1.1 keyed a scan by its text; later releases key it by a hash.
    seed([], { [`raw:${NSEC}`]: { scanMethod: 'nfc', scanRaw: NSEC, scanContainer: 'ndef-text' } });

    await runDataMigrations();

    const { rawAnnotationKey } = jest.requireActual<typeof import('wallet')>('wallet');
    expect(useTransactionAnnotationStore.getState().annotations).toEqual({
      [rawAnnotationKey(NSEC)]: { scanMethod: 'nfc', scanContainer: 'ndef-text' },
    });
    expect(savedText()).not.toMatch(KEY_TEXT);
  });

  it('leaves the text of a scanned ecash token exactly as it was, in both stores', async () => {
    const tokenScans = [
      scan('scan-1', TOKEN, { type: 'ecash' as const }),
      scan('scan-2', `${TOKEN}two`, { optionKinds: ['ecashToken', 'lightningInvoice'] }),
    ];
    const tokenNotes = {
      [`raw:${'d'.repeat(64)}`]: { scanRaw: TOKEN, scanOptionKinds: '["ecashToken"]' },
    };
    seed(tokenScans, tokenNotes);
    mockWrite.mockClear();

    await runDataMigrations();

    expect(useScanHistoryStore.getState().entries).toBe(tokenScans);
    expect(useTransactionAnnotationStore.getState().annotations).toBe(tokenNotes);
    expect(mockWrite.mock.calls.map(([name]) => name)).toEqual(['data-migration-store']);
  });

  it('does not take text it cannot fully decode for a key', async () => {
    // Encoded more deeply than the decoder follows. New scans like this are
    // not saved; one already saved is not known to be a key, and stays.
    let nested = 'https://example.test/a b';
    for (let i = 0; i < 20; i += 1) nested = encodeURIComponent(nested);
    const entries = [scan('scan-1', nested)];
    seed(entries);

    await runDataMigrations();

    expect(useScanHistoryStore.getState().entries).toBe(entries);
  });

  it('runs once: a second start reads nothing and writes nothing', async () => {
    seed([scan('scan-1', NSEC)]);
    await runDataMigrations();
    mockWrite.mockClear();
    const read = jest.spyOn(useScanHistoryStore, 'getState');

    await runDataMigrations();

    expect(read).not.toHaveBeenCalled();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('is not recorded as done while the key text is still on disk, and finishes on a later start', async () => {
    seed([scan('scan-1', NSEC)], { 'id:tx-9': { scanRaw: BUNKER } });
    // The profile write barrier drops a save without an error.
    mockWrite.mockImplementation(async () => undefined);

    await runDataMigrations();

    expect(savedText()).toMatch(KEY_TEXT);
    expect(useDataMigrationStore.getState().level).toBe(1);

    mockWrite.mockImplementation(mockSave);
    await runDataMigrations();

    expect(savedText()).not.toMatch(KEY_TEXT);
    expect(useDataMigrationStore.getState().level).toBe(LATEST);
  });
});

describe('the import of old scan links, for a profile that has not run it yet', () => {
  beforeEach(() => startAt(0));
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['a private key', `nsec1${'q'.repeat(58)}`, {}],
    ['a pairing link', `bunker://${'a'.repeat(64)}?secret=fixture`, {}],
    ['an ecash token', 'cashuBfixtureunclaimedtoken', { type: 'ecash' as const }],
    [
      'a scan offering a token',
      'bitcoin:bc1qfixture?token=cashuBfixture',
      {
        optionKinds: ['ecashToken'],
      },
    ],
  ])('copies how %s was scanned and not its text', async (_what, raw, extra) => {
    useScanHistoryStore.setState({
      entries: [
        {
          id: 'scan-1',
          raw,
          type: 'unknown',
          source: 'nfc',
          scannedAt: 1,
          transactionId: 'tx-1',
          ...extra,
        },
      ],
    });

    await runDataMigrations();

    const copied = useTransactionAnnotationStore.getState().annotations['id:tx-1'];
    expect(copied.scanMethod).toBe('nfc');
    expect(copied.scanRaw).toBeUndefined();
  });
});
