/** @jest-environment node */
import { Amount, PaymentRequest, PaymentRequestTransportType } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import { nprofileEncode } from 'nostr-tools/nip19';
import {
  captureNearbyDelivery,
  nearbyPayments,
  NEARBY_PAYMENT_PREFIX,
  paymentRequestSendLedger,
} from '@/features/nearPay/lib/nearbyPayments';

const mockStorage = new Map<string, string>();
let mockManager: Manager;
let mockOwner = 'profile-a';
let mockPeer: Record<string, unknown>;
let mockActive: Record<string, unknown> | null;
const mockNostr = jest.fn();
const mockBle = jest.fn();
const mockComplete = jest.fn();
const mockAnnotations = new Map<string, unknown>();
jest.mock('@/shared/stores/profile/transactionAnnotationStore', () => ({
  setTransactionAnnotation: (id: string, annotation: unknown) =>
    mockAnnotations.set(id, annotation),
}));
jest.mock('@/shared/lib/nostr/useEntityCache', () => ({
  readProfileRecord: () => ({ picture: 'https://profile.example/avatar.png' }),
}));
let mockListener: ((event: { messageID: string; status: string }) => void) | undefined;
let mockFailWrite = false;
jest.mock('@/shared/lib/persist/secureVault', () => ({
  createSecureVault: (owner: string, name: string) => ({
    read: async () => mockStorage.get(`${owner}:${name}`) ?? null,
    write: async (value: string) => {
      if (mockFailWrite) {
        mockFailWrite = false;
        throw new Error('storage unavailable');
      }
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

// A tapped or scanned payment request's send is recorded in the same journal,
// with no Bluetooth peer and no session: which send answers which request,
// and the saved NIP-17 delivery of one whose tag would not take the token.
describe('payment-request sends', () => {
  const key = new Uint8Array(32).fill(1);
  const tapped = 'creqAtapped';
  const dm = { nprofile: nprofileEncode({ pubkey }), message: '{"id":"sale-1","proofs":[]}' };
  const stored = () =>
    JSON.parse(mockStorage.get('profile-a:nearby-payment-journal')!).outbound as Record<
      string,
      { nostrAccepted: boolean; payload?: string; nostrEnvelope?: unknown }
    >;
  const ledger = () => paymentRequestSendLedger({ manager: mockManager, getPrivateKey: () => key });
  const sendState = (state: string | null) =>
    jest
      .mocked(mockManager.ops.send.get)
      .mockResolvedValue((state ? { id: 'send-a', state, token } : null) as never);

  it('finds the request a send answers after a restart', async () => {
    await ledger().bind('send-a', tapped);
    // A new session: a new manager and service over the same storage.
    mockManager = manager();
    expect(await ledger().list()).toEqual([{ operationId: 'send-a', paymentRequest: tapped }]);
  });

  it.each([
    ['claimed by the payee', 'finalized'],
    ['taken back', 'rolled_back'],
    ['no longer known to Coco', null],
  ])('forgets a send that is %s', async (_name, state) => {
    await ledger().bind('send-a', tapped);
    sendState(state);
    expect(await ledger().list()).toEqual([]);
    expect(stored()).toEqual({});
  });

  it('does not report a nearby send as a payment-request send', async () => {
    await captureNearbyDelivery({
      manager: mockManager,
      mintUrl: mint,
      lockPubkey: `02${pubkey}`,
    })!('send-nearby');
    expect(await ledger().list()).toEqual([]);
    // And it is not forgotten by the housekeeping either.
    expect(Object.keys(stored())).toEqual(['send-nearby']);
  });

  it('is left alone by the delivery loop: nothing goes out over Bluetooth or Nostr', async () => {
    await ledger().bind('send-a', tapped);
    await nearbyPayments(mockManager).drain(key, identity, 'Alice');
    expect(mockBle).not.toHaveBeenCalled();
    expect(mockNostr).not.toHaveBeenCalled();
    expect(mockPrepareNostr).not.toHaveBeenCalled();
  });

  it('saves the payload and the signed envelope before publishing them', async () => {
    await ledger().bind('send-a', tapped);
    mockNostr.mockImplementationOnce(async () => {
      // At the moment of publication the journal already holds both.
      expect(stored()['send-a']).toMatchObject({ payload: dm.message, nostrAccepted: false });
      expect(stored()['send-a'].nostrEnvelope).toBeDefined();
    });
    await ledger().deliver!('send-a', dm);

    expect(mockPrepareNostr).toHaveBeenCalledWith({
      senderPrivateKey: key,
      nprofile: dm.nprofile,
      message: dm.message,
    });
    expect(mockNostr).toHaveBeenCalledTimes(1);
    expect(mockNostr.mock.calls[0][0].event.content).toBe(dm.message);
    expect(stored()['send-a'].nostrAccepted).toBe(true);
    expect(mockBle).not.toHaveBeenCalled();
  });

  it('replays the same envelope when the delivery is asked for again, and from the loop', async () => {
    await ledger().bind('send-a', tapped);
    mockNostr.mockRejectedValueOnce(new Error('no relay accepted'));
    await expect(ledger().deliver!('send-a', dm)).rejects.toThrow('no relay accepted');
    expect(stored()['send-a'].nostrAccepted).toBe(false);

    // Asked again (a different message would be a different payment).
    await ledger().deliver!('send-a', { ...dm, message: '{"other":true}' });
    expect(mockPrepareNostr).toHaveBeenCalledTimes(1);
    expect(mockNostr.mock.calls[1][0]).toEqual(mockNostr.mock.calls[0][0]);
    expect(stored()['send-a'].nostrAccepted).toBe(true);
  });

  it('is retried by the delivery loop with the saved envelope, never over Bluetooth', async () => {
    await ledger().bind('send-a', tapped);
    mockNostr.mockRejectedValueOnce(new Error('no relay accepted'));
    await expect(ledger().deliver!('send-a', dm)).rejects.toThrow('no relay accepted');

    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      mockManager = manager();
      await nearbyPayments(mockManager).drain(key, identity, 'Alice');
    } finally {
      now.mockRestore();
    }
    expect(mockNostr).toHaveBeenCalledTimes(2);
    expect(mockNostr.mock.calls[1][0]).toEqual(mockNostr.mock.calls[0][0]);
    expect(mockPrepareNostr).toHaveBeenCalledTimes(1);
    expect(mockBle).not.toHaveBeenCalled();
    expect(stored()['send-a'].nostrAccepted).toBe(true);
  });

  it('publishes nothing, now or later, once the tap that asked is overtaken', async () => {
    await ledger().bind('send-a', tapped);
    let current = true;
    mockPrepareNostr.mockImplementationOnce(async ({ message }) => {
      current = false;
      return {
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
      };
    });
    await expect(ledger().deliver!('send-a', dm, () => current)).rejects.toThrow(/superseded/);
    expect(mockNostr).not.toHaveBeenCalled();

    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await nearbyPayments(mockManager).drain(key, identity, 'Alice');
    } finally {
      now.mockRestore();
    }
    expect(mockNostr).not.toHaveBeenCalled();
  });

  it('leaves nothing for the loop to publish when it is overtaken while saving', async () => {
    await ledger().bind('send-a', tapped);
    // Still the tap's own on entry and after the envelope is signed; overtaken
    // by the time the journal write that arms the delivery has finished.
    let asked = 0;
    await expect(ledger().deliver!('send-a', dm, () => ++asked <= 2)).rejects.toThrow(/superseded/);
    expect(asked).toBe(3);
    expect(mockNostr).not.toHaveBeenCalled();
    expect(stored()['send-a'].nostrAccepted).toBe(true);

    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await nearbyPayments(mockManager).drain(key, identity, 'Alice');
    } finally {
      now.mockRestore();
    }
    expect(mockNostr).not.toHaveBeenCalled();
  });

  it('refuses to deliver a send it never recorded, or without keys', async () => {
    await expect(ledger().deliver!('send-unknown', dm)).rejects.toThrow(
      'Unknown payment request send'
    );
    await ledger().bind('send-a', tapped);
    const keyless = paymentRequestSendLedger({ manager: mockManager, getPrivateKey: () => null });
    await expect(keyless.deliver!('send-a', dm)).rejects.toThrow('Nostr keys not available');
    expect(mockNostr).not.toHaveBeenCalled();
  });

  it('records nothing for a profile that is no longer the active one', async () => {
    const service = ledger();
    await service.bind('send-a', tapped);
    mockOwner = 'profile-b';
    await expect(nearbyPayments(mockManager).bindRequestSend('send-b', tapped)).rejects.toThrow(
      'Wallet profile changed'
    );
    await expect(nearbyPayments(mockManager).requestSends()).rejects.toThrow(
      'Wallet profile changed'
    );
  });
});
