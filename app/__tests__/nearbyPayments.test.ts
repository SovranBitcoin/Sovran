/** @jest-environment node */
import { Amount, PaymentRequest, PaymentRequestTransportType } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import { nprofileEncode } from 'nostr-tools/nip19';
import {
  captureNearbyDelivery,
  nearbyPayments,
  NEARBY_PAYMENT_PREFIX,
} from '@/features/nearPay/lib/nearbyPayments';
import { useProfileStore } from '@/shared/stores/global/profileStore';
import { fenceDataReset } from '@/shared/lib/account/dataResetFence';

const mockStorage = new Map<string, string>();
let mockManager: Manager;
let mockOwner = 'profile-a';
let mockPeer: Record<string, unknown>;
let mockActive: Record<string, unknown> | null;
const mockNostr = jest.fn();
const mockBle = jest.fn();
const mockComplete = jest.fn();
const mockAnnotations = new Map<string, unknown>();
/** A partial fixture where only the read fields matter. */
const loose = (value: unknown): never => value as never;

jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: (id: string, annotation: unknown) =>
    mockAnnotations.set(id, annotation),
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({
  readProfileRecord: () => ({ picture: 'https://profile.example/avatar.png' }),
}));
let mockListener: ((event: { messageID: string; status: string }) => void) | undefined;
let mockFailWrite = false;
let mockVaultReads = 0;
let mockWriteGate: Promise<void> | undefined;
jest.mock('@/shared/lib/persist/secureVault', () => ({
  createSecureVault: (owner: string, name: string) => ({
    read: async () => {
      mockVaultReads += 1;
      return mockStorage.get(`${owner}:${name}`) ?? null;
    },
    write: async (value: string) => {
      if (mockFailWrite) {
        mockFailWrite = false;
        throw new Error('storage unavailable');
      }
      await mockWriteGate;
      mockStorage.set(`${owner}:${name}`, value);
    },
  }),
}));
jest.mock('@/shared/lib/cashu/manager', () => ({
  CocoManager: { isInitialized: () => true, getInstance: () => mockManager },
}));
jest.mock('@/features/bitchat/lib/profileScope', () => ({
  getBitchatProfileScope: () => mockOwner,
}));
jest.mock('@/features/bitchat/hooks/useBLEPeers', () => ({
  useBLEPeerDirectory: { getState: () => ({ peers: [mockPeer] }) },
}));
jest.mock('@/shared/stores/runtime/nearPayStore', () => ({
  useNearPaySessionStore: { getState: () => ({ active: mockActive, complete: mockComplete }) },
}));
const mockLifecycle = { restoreStatus: 'complete' };
jest.mock('@/shared/stores/global/walletLifecycleStore', () => ({
  useWalletLifecycleStore: { getState: () => mockLifecycle },
}));
const mockPrepareNostr = jest.fn();
jest.mock('@/shared/lib/nostr/sendDirectMessage', () => ({
  ...jest.requireActual('@/shared/lib/nostr/sendDirectMessage'),
  sendDirectMessageToRelays: {
    prepare: (...args: unknown[]) => mockPrepareNostr(...args),
    publish: (...args: unknown[]) => mockNostr(...args),
  },
}));
jest.mock('@/shared/lib/cashu/offlineReceiveDleq', () => ({ requireOfflineTokenDleq: jest.fn() }));
jest.mock('bitchat-module', () => ({
  addBLEDeliveryStatusListener: (listener: typeof mockListener) => {
    mockListener = listener;
    return {
      remove: () => {
        mockListener = undefined;
      },
    };
  },
  sendBLEPrivateMessage: (...args: unknown[]) => mockBle(...args),
}));
const pubkey = 'ab'.repeat(32);
const mint = 'https://mint.example';
const identity = {
  version: 'sovran-bitchat-ble-v1' as const,
  nostrPubkey: pubkey,
  noisePrivateKeyHex: '01'.repeat(32),
  signingPrivateKeyHex: '02'.repeat(32),
};
const creq = new PaymentRequest(
  [{ type: PaymentRequestTransportType.NOSTR, target: nprofileEncode({ pubkey }) }],
  'request-a',
  undefined,
  'sat',
  [mint],
  undefined,
  false,
  { kind: 'P2PK', data: `02${pubkey}`, tags: [] }
).toEncodedRequest();
const token = {
  mint,
  unit: 'sat',
  proofs: [
    {
      id: '00'.repeat(8),
      amount: Amount.from(1),
      secret: 'test-secret',
      C: '02' + 'cd'.repeat(32),
    },
  ],
};
function manager() {
  return {
    mint: { isTrustedMint: jest.fn(async () => true) },
    recoverPendingPaymentRequestReceiveAttempts: jest.fn(async () => undefined),
    paymentRequests: {
      incoming: {
        list: jest.fn(async () => [{ requestId: 'request-a', mints: [mint] }]),
        ingestPayload: jest.fn(async () => ({
          attempt: {
            state: 'finalized',
            receiveOperationId: 'receive-a',
            transport: 'inband',
            transportMessageId: 'ble:payload',
          },
        })),
      },
    },
    ops: { send: { get: jest.fn(async () => ({ id: 'send-a', state: 'pending', token })) } },
  } as unknown as Manager;
}
beforeEach(() => {
  mockLifecycle.restoreStatus = 'complete';
  mockStorage.clear();
  mockAnnotations.clear();
  mockFailWrite = false;
  mockVaultReads = 0;
  mockPrepareNostr.mockReset();
  mockPrepareNostr.mockImplementation(async ({ message }) => ({
    event: {
      id: '1'.repeat(64),
      pubkey: '2'.repeat(64),
      sig: '3'.repeat(128),
      kind: 1059,
      created_at: 1,
      tags: [],
      content: message,
    },
    relays: ['wss://relay.example'],
  }));
  mockNostr.mockReset();
  mockBle.mockReset();
  mockComplete.mockReset();
  mockOwner = 'profile-a';
  mockManager = manager();
  mockPeer = {
    peerID: 'peer-a',
    nostrPubkeyHex: pubkey,
    creq,
    walletCapabilityExpiresAt: Date.now() + 120_000,
  };
  mockActive = { id: 'session-a', recipient: mockPeer };
  mockNostr.mockResolvedValue(undefined);
  mockBle.mockImplementation(async ({ messageID: id }: { messageID: string }) => {
    mockListener?.({ messageID: id, status: 'delivered' });
  });
});

it('recovers an operation-bound intent and sends identical NUT-18 bytes over both transports', async () => {
  const bind = captureNearbyDelivery({
    manager: mockManager,
    mintUrl: mint,
    lockPubkey: `02${pubkey}`,
  });
  expect(bind).toBeDefined();
  await bind!('send-a');
  // Restart after execution, before payload persistence. The operation and its
  // original recipient survive; a new UI session must not redirect the token.
  mockManager = manager();
  mockActive = { id: 'new-session', recipient: { ...mockPeer, peerID: 'other-peer' } };
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  const bleContent = mockBle.mock.calls[0][0].content;
  const nostrContent = mockNostr.mock.calls[0][0].event.content;
  expect(bleContent).toBe(NEARBY_PAYMENT_PREFIX + nostrContent);
  expect(JSON.parse(nostrContent)).toMatchObject({
    id: 'request-a',
    mint,
    unit: 'sat',
    proofs: [{ amount: 1, secret: 'test-secret' }],
  });
  expect(mockBle.mock.calls[0][0].peerID).toBe('peer-a');
  expect(mockComplete).not.toHaveBeenCalled();
});

it('retains the same payload after transport failure and never creates a second send', async () => {
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  mockBle.mockRejectedValueOnce(new Error('offline'));
  mockNostr.mockRejectedValueOnce(new Error('offline'));
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockComplete).not.toHaveBeenCalled();
  const first = mockNostr.mock.calls[0][0].event.content;
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  try {
    await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
    expect(mockNostr.mock.calls[1][0].event.content).toBe(first);
    expect(mockComplete).toHaveBeenCalledTimes(1);
    expect(mockPrepareNostr).toHaveBeenCalledTimes(1);
    expect(mockNostr.mock.calls[1][0]).toEqual(mockNostr.mock.calls[0][0]);
  } finally {
    now.mockRestore();
  }
});

it('stops a stale profile before either transport publishes', async () => {
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  const service = nearbyPayments(mockManager);
  mockOwner = 'profile-b';
  await service.drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockBle).not.toHaveBeenCalled();
  expect(mockNostr).not.toHaveBeenCalled();
});

function incomingPayload() {
  return JSON.stringify({
    id: 'request-a',
    mint,
    unit: 'sat',
    proofs: [
      {
        ...token.proofs[0],
        amount: 1,
        secret: JSON.stringify(['P2PK', { nonce: 'n', data: `02${pubkey}`, tags: [] }]),
      },
    ],
  });
}

it('retains rejected payment bytes across restart without claiming them again', async () => {
  const rejectedResult = { attempt: { id: 'attempt-a', state: 'rejected' } };
  jest
    .mocked(mockManager.paymentRequests.incoming.ingestPayload)
    .mockResolvedValue(rejectedResult as never);
  const payload = incomingPayload();
  await nearbyPayments(mockManager).ingest(payload, pubkey);
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  const journal = JSON.parse(mockStorage.get('profile-a:nearby-payment-journal')!);
  expect(Object.values(journal.inbound)).toEqual([{ payload, rejected: true }]);
  mockManager = manager();
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockManager.paymentRequests.incoming.ingestPayload).not.toHaveBeenCalled();
});

it.each([
  ['unknown', false],
  ['not-needed', true],
  ['pending', false],
  ['in-progress', false],
  ['complete', true],
  ['failed', false],
] as const)(
  'claims a payment that arrived nearby only once the restore has settled: %s, %s',
  async (restoreStatus, claims) => {
    mockLifecycle.restoreStatus = restoreStatus;
    await nearbyPayments(mockManager).ingest(incomingPayload(), pubkey);
    await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
    expect(mockManager.paymentRequests.incoming.ingestPayload).toHaveBeenCalledTimes(
      claims ? 1 : 0
    );
  }
);

it('refuses invalid radio input before it occupies durable inbox capacity', async () => {
  const payload = JSON.stringify({
    id: 'request-a',
    mint,
    unit: 'sat',
    proofs: [{ ...token.proofs[0], amount: 1 }],
  });
  await expect(nearbyPayments(mockManager).ingest(payload, pubkey)).rejects.toThrow('not locked');
  expect(mockStorage.size).toBe(0);
  const valid = incomingPayload();
  await nearbyPayments(mockManager).ingest(valid, pubkey);
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockManager.paymentRequests.incoming.ingestPayload).toHaveBeenCalledWith(
    valid,
    expect.objectContaining({ transport: 'inband' })
  );
});

it.each([
  ['id', 'error'],
  ['id', 'false'],
  ['id', '12345'],
  ['dleq', { e: '12345', s: 'aa'.repeat(32), r: 'bb'.repeat(32) }],
  ['dleq', { e: 'aa'.repeat(32), s: 'false', r: 'bb'.repeat(32) }],
])(
  'refuses a proof with malformed %s hex before decoding or touching the inbox',
  async (field, value) => {
    const valid = JSON.parse(incomingPayload());
    const payload = JSON.stringify({
      ...valid,
      proofs: [{ ...valid.proofs[0], [field]: value }],
    });
    const failure = await nearbyPayments(mockManager)
      .ingest(payload, pubkey)
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toMatch(/hex string expected/);
    expect(mockStorage.size).toBe(0);
    expect(mockManager.paymentRequests.incoming.list).not.toHaveBeenCalled();
    expect(mockManager.mint.isTrustedMint).not.toHaveBeenCalled();
  }
);

it('resumes an existing delivery after a later journal write fails', async () => {
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  mockFailWrite = true;
  await expect(nearbyPayments(mockManager).ingest(incomingPayload(), pubkey)).rejects.toThrow(
    'storage unavailable'
  );
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockNostr.mock.calls[0][0].event.content).toContain('"id":"request-a"');
});

it('keeps outbound delivery and retries moving while inbound mint recovery is stalled', async () => {
  let resumeRecovery!: () => void;
  const recovery = new Promise<void>((resolve) => {
    resumeRecovery = resolve;
  });
  jest.mocked(mockManager.recoverPendingPaymentRequestReceiveAttempts).mockReturnValue(recovery);
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  const service = nearbyPayments(mockManager);
  await service.ingest(incomingPayload(), pubkey);
  const first = service.drain(new Uint8Array(32).fill(1), identity, 'Alice');
  let second: Promise<void> | undefined;
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    // Every other boundary is resolved; yield the microtask queue while the mint stays blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockBle).toHaveBeenCalledTimes(1);
    expect(mockNostr).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 31_000);
    second = service.drain(new Uint8Array(32).fill(1), identity, 'Alice');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockBle).toHaveBeenCalledTimes(2);
    expect(mockManager.recoverPendingPaymentRequestReceiveAttempts).toHaveBeenCalledTimes(1);
  } finally {
    resumeRecovery();
    await Promise.all([first, second]);
    clock.mockRestore();
  }
});

it.each(['inband', 'nostr'])(
  'preserves sender and the winning %s transport on the canonical receive',
  async (transport) => {
    const senderPubkey = 'cd'.repeat(32);
    const finalizedResult = {
      attempt: {
        state: 'finalized',
        receiveOperationId: 'receive-a',
        senderPubkey,
        transport,
        transportMessageId: transport === 'inband' ? 'ble:payload' : 'nostr-wrap',
      },
    };
    jest
      .mocked(mockManager.paymentRequests.incoming.ingestPayload)
      .mockResolvedValue(
        finalizedResult as Awaited<
          ReturnType<Manager['paymentRequests']['incoming']['ingestPayload']>
        >
      );
    const service = nearbyPayments(mockManager);
    await service.ingest(incomingPayload(), pubkey, senderPubkey);
    await service.drain(new Uint8Array(32).fill(1), identity, 'Alice');
    expect(mockAnnotations.get('id:receive:receive-a')).toEqual({
      lock: { type: 'p2pk', direction: 'incoming' },
      ...(transport === 'inband' ? { scan: { method: 'ble' } } : {}),
      counterparty: {
        pubkey: senderPubkey,
        direction: 'sender',
        avatarUrl: 'https://profile.example/avatar.png',
      },
    });
    const journal = JSON.parse(mockStorage.get('profile-a:nearby-payment-journal')!);
    expect(journal.inbound).toEqual({});
  }
);

describe('idle cost', () => {
  const drain = () =>
    nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');

  it('reads the vault once, then serves a minute of idle 5 s drains from memory', async () => {
    await drain();
    const afterFirst = mockVaultReads;
    expect(afterFirst).toBeLessThanOrEqual(2);
    for (let tick = 0; tick < 12; tick++) await drain();
    // Each drain used to read the vault twice (receive + deliver): 24 a minute.
    expect(mockVaultReads - afterFirst).toBe(0);
    expect(nearbyPayments(mockManager).hasPendingWork()).toBe(false);
  });

  it('reports work while a delivery is pending and retries it after the same 30 s back-off', async () => {
    const service = nearbyPayments(mockManager);
    const changes = jest.fn();
    service.subscribe(changes);
    await drain();
    expect(service.hasPendingWork()).toBe(false);
    await captureNearbyDelivery({
      manager: mockManager,
      mintUrl: mint,
      lockPubkey: `02${pubkey}`,
    })!('send-a');
    expect(changes).toHaveBeenCalled();
    expect(service.hasPendingWork()).toBe(true);
    mockBle.mockRejectedValue(new Error('offline'));
    mockNostr.mockRejectedValue(new Error('offline'));
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await drain();
      expect(mockNostr).toHaveBeenCalledTimes(1);
      // The 5 s pump keeps running while the delivery is pending ...
      for (let elapsed = 5_000; elapsed < 30_000; elapsed += 5_000) {
        clock.mockReturnValue(start + elapsed);
        expect(service.hasPendingWork()).toBe(true);
        await drain();
      }
      expect(mockNostr).toHaveBeenCalledTimes(1);
      // ... and the tick at 30 s retries.
      clock.mockReturnValue(start + 30_000);
      await drain();
      expect(mockNostr).toHaveBeenCalledTimes(2);
      // Settled by the recipient: the journal empties and the pump may stop.
      jest
        .mocked(mockManager.ops.send.get)
        .mockResolvedValue(loose({ id: 'send-a', state: 'finalized', token }));
      await drain();
      expect(service.hasPendingWork()).toBe(false);
      expect(JSON.parse(mockStorage.get('profile-a:nearby-payment-journal')!).outbound).toEqual({});
    } finally {
      clock.mockRestore();
    }
  });

  it('counts an unclaimed payment as work, but not one Coco rejected', async () => {
    const service = nearbyPayments(mockManager);
    jest
      .mocked(mockManager.paymentRequests.incoming.ingestPayload)
      .mockRejectedValueOnce(new Error('mint offline'));
    await service.ingest(incomingPayload(), pubkey);
    await drain();
    expect(service.hasPendingWork()).toBe(true);
    jest
      .mocked(mockManager.paymentRequests.incoming.ingestPayload)
      .mockResolvedValue(loose({ attempt: { id: 'attempt-a', state: 'rejected' } }));
    await drain();
    expect(service.hasPendingWork()).toBe(false);
  });

  it('reads the vault again after a write fails', async () => {
    await drain();
    mockFailWrite = true;
    await expect(nearbyPayments(mockManager).ingest(incomingPayload(), pubkey)).rejects.toThrow(
      'storage unavailable'
    );
    const before = mockVaultReads;
    await drain();
    expect(mockVaultReads).toBeGreaterThan(before);
    const reread = mockVaultReads;
    await drain();
    expect(mockVaultReads).toBe(reread);
  });
});

it('reads an unreadable journal again on the next drain instead of caching the failure', async () => {
  mockStorage.set('profile-a:nearby-payment-journal', '{not json');
  await expect(
    nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice')
  ).rejects.toThrow();
  expect(nearbyPayments(mockManager).hasPendingWork()).toBe(true);
  mockStorage.delete('profile-a:nearby-payment-journal');
  const before = mockVaultReads;
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockVaultReads).toBeGreaterThan(before);
  expect(nearbyPayments(mockManager).hasPendingWork()).toBe(false);
});

it('does not put cached payment bytes back after Delete All clears the vault', async () => {
  let publishStarted!: () => void;
  let finishPublish!: () => void;
  const started = new Promise<void>((resolve) => {
    publishStarted = resolve;
  });
  const publishing = new Promise<void>((resolve) => {
    finishPublish = resolve;
  });
  mockNostr.mockImplementationOnce(() => {
    publishStarted();
    return publishing;
  });
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  const oldService = nearbyPayments(mockManager);
  const drain = oldService.drain(new Uint8Array(32).fill(1), identity, 'Alice');
  await started;

  // Delete All retires the manager, then erases SecureStore before restarting JS.
  mockManager = manager();
  const vaultKey = 'profile-a:nearby-payment-journal';
  mockStorage.delete(vaultKey);
  finishPublish();
  await drain;

  const raw = mockStorage.get(vaultKey);
  expect(raw ? JSON.parse(raw).outbound : {}).toEqual({});
});

it('writes nothing for a service retired by the Delete All fence, even on the same manager', async () => {
  let publishStarted!: () => void;
  let finishPublish!: () => void;
  const started = new Promise<void>((resolve) => {
    publishStarted = resolve;
  });
  mockNostr.mockImplementationOnce(() => {
    publishStarted();
    return new Promise<void>((resolve) => {
      finishPublish = resolve;
    });
  });
  await captureNearbyDelivery({ manager: mockManager, mintUrl: mint, lockPubkey: `02${pubkey}` })!(
    'send-a'
  );
  const drain = nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  await started;
  void fenceDataReset();
  const vaultKey = 'profile-a:nearby-payment-journal';
  mockStorage.delete(vaultKey);
  finishPublish();
  await drain;
  expect(mockStorage.has(vaultKey)).toBe(false);
  // The same manager gets a fresh service that reads the (now empty) vault.
  expect(nearbyPayments(mockManager).hasPendingWork()).toBe(true);
});

it('shares one vault read between the receive and delivery halves of a cold drain', async () => {
  mockStorage.set(
    'profile-a:nearby-payment-journal',
    JSON.stringify({ version: 1, outbound: {}, inbound: {} })
  );
  await nearbyPayments(mockManager).drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(mockVaultReads).toBe(1);
});

it('Delete All can wait for a vault write that had already started', async () => {
  let releaseWrite!: () => void;
  mockWriteGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const bound = captureNearbyDelivery({
    manager: mockManager,
    mintUrl: mint,
    lockPubkey: `02${pubkey}`,
  })!('send-a');
  await new Promise<void>((resolve) => setImmediate(resolve));
  let settled = false;
  const fenced = fenceDataReset().then(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  releaseWrite();
  mockWriteGate = undefined;
  await bound;
  await fenced;
  // The clear that follows the fence is the last word.
  mockStorage.delete('profile-a:nearby-payment-journal');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(mockStorage.has('profile-a:nearby-payment-journal')).toBe(false);
});

it('a profile switch drops the in-memory journal at once and retires its service', async () => {
  const service = nearbyPayments(mockManager);
  await service.drain(new Uint8Array(32).fill(1), identity, 'Alice');
  expect(service.hasPendingWork()).toBe(false);
  useProfileStore.setState({ activeAccountIndex: 7 });
  expect(service.hasPendingWork()).toBe(true); // nothing is held in memory any more
  // Same scope and manager objects again (A -> B -> A): still retired.
  await expect(
    service.bind('send-z', {
      peerID: 'p',
      pubkey,
      creq,
      sessionID: 's',
      bleAccepted: false,
      nostrAccepted: false,
      nextAttemptAt: 0,
    })
  ).rejects.toThrow('Wallet profile changed');
});

it('removing another, inactive profile keeps the active service writing', async () => {
  const entry = (accountIndex: number, owner: string) =>
    loose({ accountIndex, pubkey: owner, source: 'derived' });
  useProfileStore.setState({ activeAccountIndex: 0, profiles: [entry(0, 'a'), entry(1, 'b')] });
  const service = nearbyPayments(mockManager);
  useProfileStore.setState({ profiles: [entry(0, 'a')] });
  await service.ingest(incomingPayload(), pubkey);
  expect(mockStorage.get('profile-a:nearby-payment-journal')).toContain('request-a');
});
