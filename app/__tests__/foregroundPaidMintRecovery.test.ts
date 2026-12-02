/** @jest-environment node */
import type { AppStateStatus } from 'react-native';
import {
  createBlindSignature,
  createNewMintKeys,
  pointFromHex,
  serializeMintKeys,
} from '@cashu/cashu-ts';
import { initializeCoco, MemoryRepositories, type WebSocketLike } from '@cashu/coco-core';
import { createWalletForegroundGate } from '@/shared/lib/cashu/manager';

jest.mock('@/shared/lib/logger', () => ({
  cashuLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));
jest.mock('npubcash-sdk', () => ({ JWTAuthProvider: class {}, NPCClient: class {} }));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn(), deleteDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({ documentDirectory: 'file:///docs/' }));
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }));
jest.mock('@sovranbitcoin/coco-cashu-plugin-p2pk-import', () => ({
  createP2PKImportPlugin: jest.fn(() => ({})),
}));
jest.mock('wallet', () => ({ createCashuSeedGetter: jest.fn(), withTimeout: jest.fn() }));
jest.mock('@/shared/lib/nostr/secureStorage', () => ({}));
jest.mock('@/shared/lib/nostr/keyDerivation', () => ({}));
jest.mock('@/shared/lib/cashu/cocoRepositories', () => ({}));
jest.mock('@/shared/lib/cashu/managerInternals', () => ({}));
jest.mock('@/shared/lib/cashu/walletDatabaseRecord', () => ({}));
jest.mock('@/shared/lib/nostr/accountIntegrity', () => ({ checkStagedCredentials: () => null }));
jest.mock('@/shared/lib/cashu/paymentRequestNostrTransport', () => ({}));

/**
 * A Lightning invoice that was paid must end as ecash once the app is in front
 * again. The real Coco session and the real foreground gate run over a mint
 * that signs; only the network is faked. Polling is slowed past the length of
 * a test, so what claims a payment here is the return to the foreground.
 */
const MINT = 'https://mint.example';
const AMOUNT = 10;

function fakeMint() {
  const keys = createNewMintKeys(10, new Uint8Array(32).fill(7), { unit: 'sat' });
  const mint = {
    paid: false,
    issued: false,
    issueRequests: 0,
    quoteRequests: 0,
    /** False: a question about the quote is never answered. */
    answersQuote: true,
    sockets: 0,
    quote: () => ({
      quote: 'q1',
      method: 'bolt11',
      request: 'lnbc1',
      unit: 'sat',
      amount: AMOUNT,
      expiry: 9_999_999_999,
      state: mint.issued ? 'ISSUED' : mint.paid ? 'PAID' : 'UNPAID',
      amount_paid: mint.paid ? AMOUNT : 0,
      amount_issued: mint.issued ? AMOUNT : 0,
      updated_at: null,
    }),
    async fetch(input: unknown, init?: { body?: unknown }): Promise<Response> {
      const path = new URL(String(input)).pathname;
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status });
      if (path === '/v1/info') {
        return json({
          name: 'Mint',
          pubkey: `02${'a'.repeat(64)}`,
          version: 'test/1',
          contact: [],
          nuts: {
            4: { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
            5: { methods: [], disabled: false },
            9: { supported: true },
            17: { supported: [{ method: 'bolt11', unit: 'sat', commands: ['bolt11_mint_quote'] }] },
          },
        });
      }
      if (path === '/v1/keysets') {
        return json({
          keysets: [{ id: keys.keysetId, unit: 'sat', active: true, input_fee_ppk: 0 }],
        });
      }
      if (path.startsWith('/v1/keys/')) {
        return json({
          keysets: [{ id: keys.keysetId, unit: 'sat', keys: serializeMintKeys(keys.pubKeys) }],
        });
      }
      if (path === '/v1/mint/quote/bolt11') return json(mint.quote());
      if (path.startsWith('/v1/mint/quote/bolt11/')) {
        mint.quoteRequests += 1;
        return mint.answersQuote ? json(mint.quote()) : new Promise<Response>(() => undefined);
      }
      if (path === '/v1/mint/bolt11') {
        mint.issueRequests += 1;
        const { outputs } = JSON.parse(String(init?.body)) as {
          outputs: { amount: number; B_: string }[];
        };
        mint.issued = true;
        return json({
          signatures: outputs.map(({ amount, B_ }) => {
            const { C_ } = createBlindSignature(
              pointFromHex(B_),
              keys.privKeys[String(amount)],
              keys.keysetId
            );
            return { id: keys.keysetId, amount, C_: C_.toHex(true) };
          }),
        });
      }
      if (path === '/v1/restore') return json({ outputs: [], signatures: [] });
      return json({ error: `unhandled ${path}` }, 404);
    },
    /** Answers each subscription with the quote as it is, as NUT-17 asks. */
    socket(): WebSocketLike {
      mint.sockets += 1;
      const listeners = new Map<string, Set<(event: never) => void>>();
      const emit = (type: string, event: unknown) =>
        listeners.get(type)?.forEach((listener) => listener(event as never));
      setTimeout(() => emit('open', {}), 0);
      return {
        send(data: string) {
          const message = JSON.parse(data);
          if (message.method !== 'subscribe') return;
          const { subId } = message.params;
          const say = (value: unknown) => emit('message', { data: JSON.stringify(value) });
          setTimeout(() => {
            say({ jsonrpc: '2.0', id: message.id, result: { status: 'OK', subId } });
            say({ jsonrpc: '2.0', method: 'subscribe', params: { subId, payload: mint.quote() } });
          }, 0);
        },
        close: () => undefined,
        addEventListener(type: string, listener: (event: never) => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)?.add(listener);
        },
        removeEventListener(type: string, listener: (event: never) => void) {
          listeners.get(type)?.delete(listener);
        },
      };
    },
  };
  return mint;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(holds: () => Promise<boolean> | boolean, withinMs = 4_000) {
  const end = Date.now() + withinMs;
  while (Date.now() < end) {
    if (await holds()) return;
    await pause(20);
  }
  throw new Error('did not happen in time');
}

async function openWallet() {
  const mint = fakeMint();
  jest.spyOn(globalThis, 'fetch').mockImplementation(mint.fetch as typeof fetch);
  const manager = await initializeCoco({
    repo: new MemoryRepositories(),
    seedGetter: async () => new Uint8Array(64).fill(1),
    webSocketFactory: () => mint.socket(),
    subscriptions: { slowPollingIntervalMs: 600_000, fastPollingIntervalMs: 600_000 },
    processors: { mintOperationProcessor: { processIntervalMs: 20 } },
  });
  await manager.mint.addMint(MINT, { trusted: true });
  const quote = await manager.quotes.mint.create({
    mintUrl: MINT,
    method: 'bolt11',
    amount: { amount: AMOUNT, unit: 'sat' },
  });
  const operation = await manager.ops.mint.prepare({ quote, amount: AMOUNT });
  await until(() => mint.sockets > 0);
  await pause(200);

  const listeners = new Set<(state: AppStateStatus) => void>();
  const appState = {
    currentState: 'active' as AppStateStatus,
    addEventListener: (_type: 'change', listener: (state: AppStateStatus) => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
  const gate = createWalletForegroundGate({
    appState,
    manager,
    npcAccount: () => null,
    socketCloses: null,
  });
  const set = (state: AppStateStatus) => {
    appState.currentState = state;
    for (const listener of [...listeners]) listener(state);
  };
  return {
    mint,
    manager,
    operation,
    state: async () => (await manager.ops.mint.get(operation.id))?.state,
    ready: async () => Number(String((await manager.wallet.balances.byMint())[MINT]?.total ?? 0)),
    /**
     * The mint reports the invoice paid while it is not trusted: the claim
     * fails before it starts, and the operation stays pending. Coco publishes
     * no second update for a quote it already knows to be paid.
     */
    async seePaidUnclaimed() {
      await manager.mint.untrustMint(MINT);
      mint.paid = true;
      await manager.quotes.mint.refresh({ mintUrl: MINT, quoteId: 'q1' });
      await pause(100);
      await manager.waitForMintOperationProcessor();
    },
    async leaveAndReturn() {
      set('background');
      await pause(50);
      set('active');
    },
    async close() {
      await gate.dispose();
      await manager.dispose();
    },
  };
}

describe('a Lightning payment after the app returns to the foreground', () => {
  let wallet: Awaited<ReturnType<typeof openWallet>>;

  beforeEach(async () => {
    wallet = await openWallet();
  });

  afterEach(async () => {
    await wallet.close();
    jest.restoreAllMocks();
  });

  it('is claimed when the invoice was paid while the app was away', async () => {
    expect(await wallet.state()).toBe('pending');
    wallet.mint.paid = true;
    await wallet.leaveAndReturn();
    await until(async () => (await wallet.state()) === 'finalized');
    expect(await wallet.ready()).toBe(AMOUNT);
    expect(wallet.mint.issueRequests).toBe(1);
  });

  it('is claimed when it was already seen paid and its claim had failed', async () => {
    await wallet.seePaidUnclaimed();
    await wallet.manager.mint.trustMint(MINT);
    await pause(200);
    expect(await wallet.state()).toBe('pending');
    expect(await wallet.ready()).toBe(0);

    await wallet.leaveAndReturn();
    await until(async () => (await wallet.state()) === 'finalized');
    expect(await wallet.ready()).toBe(AMOUNT);
    expect(wallet.mint.issueRequests).toBe(1);
  });

  // The claim Coco's own queue made before it was removed: straight to issuing,
  // from what the wallet already holds. A mint that issues but no longer
  // answers about the quote must not keep the money waiting.
  it('is claimed from what the wallet already knows, without asking again', async () => {
    await wallet.seePaidUnclaimed();
    await wallet.manager.mint.trustMint(MINT);
    await pause(200);
    wallet.mint.answersQuote = false;
    const asked = wallet.mint.quoteRequests;

    await wallet.leaveAndReturn();
    await until(async () => (await wallet.state()) === 'finalized');
    expect(await wallet.ready()).toBe(AMOUNT);
    expect(wallet.mint.quoteRequests).toBe(asked);
  });

  it('is left alone while its mint is not trusted', async () => {
    await wallet.seePaidUnclaimed();
    const requests = wallet.mint.quoteRequests;
    await wallet.leaveAndReturn();
    await pause(1_500);
    expect(wallet.mint.quoteRequests).toBe(requests);
    expect(wallet.mint.issueRequests).toBe(0);
    expect(await wallet.state()).toBe('pending');
  });
});
