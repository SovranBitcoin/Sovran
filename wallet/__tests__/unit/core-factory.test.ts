/**
 * DO NOT modify tests to make them pass.
 * Tests define expected behavior — they are the specification.
 * If a test fails, fix the implementation, not the test.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * core-factory.test.ts — createColada + walletContextTracker
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Tests the framework-agnostic factory and wallet context tracker that form
 * the core of colada's integration layer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createColada } from '../../src/core/createColada';
import { createWalletContextTracker } from '../../src/core/walletContextTracker';
import { createAmountEntryMethodContext } from '../../src/mint-capabilities';
import { getAvailableActions } from '../../src/screen-actions/availability';

const MINT1 = 'https://mint1.example.com';
const MINT2 = 'https://mint2.example.com';

// ---------------------------------------------------------------------------
// Mock Manager
// ---------------------------------------------------------------------------

type EventHandler = (...args: any[]) => void;

function createMockManager() {
  const eventHandlers = new Map<string, Set<EventHandler>>();

  const manager = {
    mint: {
      getAllTrustedMints: vi.fn().mockResolvedValue([
        { mintUrl: MINT1 },
        { mintUrl: MINT2 },
      ]),
      isTrustedMint: vi.fn().mockResolvedValue(true),
      addMint: vi.fn(),
      getMintInfo: vi.fn().mockResolvedValue({ name: 'Test Mint' }),
    },
    wallet: {
      balances: {
        byMintAndUnit: vi.fn().mockResolvedValue({
          [MINT1]: { sat: { spendable: 1000, reserved: 0, total: 1000 } },
          [MINT2]: { sat: { spendable: 500, reserved: 0, total: 500 } },
        }),
        total: vi.fn().mockResolvedValue({ spendable: 1500, reserved: 0, total: 1500 }),
      },
      send: vi.fn(),
      receive: vi.fn(),
      processPaymentRequest: vi.fn(),
      preparePaymentRequestTransaction: vi.fn(),
      handleHttpPaymentRequest: vi.fn(),
      handleInbandPaymentRequest: vi.fn(),
    },
    history: {
      getPaginatedHistory: vi.fn().mockResolvedValue([]),
    },
    send: {
      prepareSend: vi.fn(),
      executePreparedSend: vi.fn(),
      getOperation: vi.fn(),
      checkPendingOperation: vi.fn(),
      rollback: vi.fn(),
    },
    quotes: {
      createMintQuote: vi.fn(),
      prepareMeltBolt11: vi.fn(),
      executeMelt: vi.fn(),
      rollbackMelt: vi.fn(),
    },
    keyring: {
      getLatestKeyPair: vi.fn(),
      generateKeyPair: vi.fn(),
    },
    on: vi.fn((event: string, handler: EventHandler) => {
      if (!eventHandlers.has(event)) eventHandlers.set(event, new Set());
      eventHandlers.get(event)!.add(handler);
      return () => eventHandlers.get(event)?.delete(handler);
    }),
    // Changed on 2026-11-28 with the owner's approval: the fake offered notes
    // as `proofService.getReadyProofs`, which the pinned Coco does
    // not have. It now offers the read Coco has and the wallet uses,
    // `proofRepository.getAvailableProofs`, reached by the same cast.
    proofRepository: {
      getAvailableProofs: vi.fn().mockResolvedValue([
        { amount: 1, unit: 'sat' },
        { amount: 2, unit: 'sat' },
        { amount: 4, unit: 'sat' },
        { amount: 8, unit: 'sat' },
        { amount: 64, unit: 'sat' },
      ]),
    },
  };

  function emit(event: string, data?: any) {
    const handlers = eventHandlers.get(event);
    if (handlers) {
      for (const handler of handlers) handler(data);
    }
  }

  return { manager: manager as any, emit };
}

// ---------------------------------------------------------------------------
// createColada
// ---------------------------------------------------------------------------

describe('createColada', () => {
  it('returns an instance with tracker, operations, and dispose', () => {
    const { manager } = createMockManager();
    const instance = createColada({ manager });

    expect(instance.tracker).toBeDefined();
    expect(instance.getWalletContext).toBeDefined();
    expect(instance.subscribeWalletContext).toBeDefined();
    expect(instance.operations).toBeDefined();
    expect(instance.dispose).toBeDefined();

    instance.dispose();
  });

  it('operations include built-in wallet operations', () => {
    const { manager } = createMockManager();
    const instance = createColada({ manager });
    const ops = instance.operations;

    // Core operations provided by defaultOperations
    expect(ops.executeSend).toBeDefined();
    expect(ops.executeMelt).toBeDefined();
    expect(ops.buildMintListItems).toBeDefined();
    expect(ops.buildMintReviewInfo).toBeDefined();
    expect(ops.checkSendStatus).toBeDefined();
    expect(ops.rollbackSend).toBeDefined();
    expect(ops.rollbackMelt).toBeDefined();
    expect(ops.isMintTrusted).toBeDefined();
    expect(ops.trustMint).toBeDefined();
    expect(ops.executeNfcSend).toBeDefined();

    instance.dispose();
  });

  it('does not include app-specific operations (linkTransaction, sendNostrDM)', () => {
    const { manager } = createMockManager();
    const instance = createColada({ manager });

    // These are app-specific — not included in defaultOperations
    expect(instance.operations.linkTransaction).toBeUndefined();
    expect(instance.operations.sendNostrDM).toBeUndefined();

    instance.dispose();
  });

  it('dispose cleans up the tracker', () => {
    const { manager } = createMockManager();
    const instance = createColada({ manager });

    expect(() => instance.dispose()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// WalletContextTracker
// ---------------------------------------------------------------------------

describe('createWalletContextTracker', () => {
  let mockManager: ReturnType<typeof createMockManager>;

  beforeEach(() => {
    mockManager = createMockManager();
    // The tracker's refreshes are promise chains; the fake clock drains them
    // without any test waiting on real time.
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Let the tracker's pending refreshes settle. */
  const settle = (ms = 50) => vi.advanceTimersByTimeAsync(ms);

  it('auto-refreshes on creation from Manager state', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);

    // The tracker calls refresh() in the constructor (async)
    // Wait for it to complete
    await settle();

    const ctx = tracker.getContext();
    expect(ctx.trustedMintUrls).toEqual([MINT1, MINT2]);
    expect(ctx.mintBalances).toEqual({ [MINT1]: 1000, [MINT2]: 500 });

    tracker.dispose();
  });

  // Renamed on 2026-11-28 with the owner's approval, from "refresh() populates
  // proof amounts from proofService": the pinned Coco has no such service.
  it('refresh() populates proof amounts from the proof repository', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);

    // Wait for constructor's auto-refresh to complete, then refresh again
    await settle();
    await tracker.refresh();

    const ctx = tracker.getContext();
    expect(ctx.proofAmounts[MINT1]).toEqual([1, 2, 4, 8, 64]);
    expect(ctx.proofAmounts[MINT2]).toEqual([1, 2, 4, 8, 64]);

    tracker.dispose();
  });

  it('reads preferredMintUrl from getPreferredMintUrl getter', async () => {
    let preferred: string | undefined = MINT1;
    const tracker = createWalletContextTracker(mockManager.manager, {
      getPreferredMintUrl: () => preferred,
    });
    await tracker.refresh();

    expect(tracker.getContext().preferredMintUrl).toBe(MINT1);

    preferred = undefined;
    expect(tracker.getContext().preferredMintUrl).toBeUndefined();

    preferred = MINT2;
    expect(tracker.getContext().preferredMintUrl).toBe(MINT2);

    tracker.dispose();
  });

  it('preferredMintUrl is undefined when no getter is provided', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);
    await tracker.refresh();

    expect(tracker.getContext().preferredMintUrl).toBeUndefined();

    tracker.dispose();
  });

  it('unsubscribe stops notifications', () => {
    const tracker = createWalletContextTracker(mockManager.manager);
    const listener = vi.fn();
    const unsub = tracker.subscribe(listener);

    unsub();
    // Trigger an event — listener should not fire
    mockManager.emit('proofs:saved', {});
    expect(listener).not.toHaveBeenCalled();

    tracker.dispose();
  });

  it('serves per-unit views of balances and proofs (getActiveUnit)', async () => {
    let unit = 'sat';
    mockManager.manager.wallet.balances.byMintAndUnit.mockResolvedValue({
      [MINT1]: {
        sat: { spendable: 1000, reserved: 0, total: 1000 },
        usd: { spendable: 250, reserved: 0, total: 250 },
      },
    });
    // Changed on 2026-11-28 with the owner's approval: the pinned Coco's read
    // (see the fake above), in place of `proofService.getReadyProofs`.
    mockManager.manager.proofRepository.getAvailableProofs.mockResolvedValue([
      { amount: 64, unit: 'sat' },
      { amount: 8, unit: 'sat' },
      { amount: 200, unit: 'usd' },
      { amount: 50, unit: 'usd' },
    ]);
    const tracker = createWalletContextTracker(mockManager.manager, {
      getActiveUnit: () => unit,
    });
    // The constructor's auto-refresh coalesces an immediate refresh() call;
    // wait for it to settle like the sibling tests do.
    await settle();
    await tracker.refresh();

    expect(tracker.getContext().unitBalances).toEqual({
      sat: { [MINT1]: 1000 }, usd: { [MINT1]: 250 },
    });
    // sat view: usd proofs and balances are invisible
    expect(tracker.getContext().mintBalances[MINT1]).toBe(1000);
    expect(tracker.getContext().proofAmounts[MINT1]).toEqual([8, 64]);

    // usd view derives instantly from the same snapshot — no refresh needed
    unit = 'usd';
    expect(tracker.getContext().mintBalances[MINT1]).toBe(250);
    expect(tracker.getContext().proofAmounts[MINT1]).toEqual([50, 200]);

    tracker.dispose();
  });

  it('keeps a mint across the testnut split from enabling a payment method', async () => {
    // MINT2 is a testnut mint whose onchain floor is 1; MINT1 is the real mint
    // and floors onchain at 10,000. On the real account, 1 sat must not be
    // receivable onchain just because the test mint would take it.
    const onchain = (min_amount: number) => ({
      nuts: { '4': { methods: [{ method: 'onchain', unit: 'sat', min_amount }] } },
    });
    mockManager.manager.mint.getAllTrustedMints.mockResolvedValue([
      { mintUrl: MINT1, mintInfo: onchain(10_000) },
      { mintUrl: MINT2, mintInfo: onchain(1) },
    ]);
    let testnutAccount = false;
    const tracker = createWalletContextTracker(mockManager.manager, {
      isTestnutMint: (mintUrl) => mintUrl === MINT2,
      isTestnutAccount: () => testnutAccount,
    });
    await settle();
    await tracker.refresh();

    const onchainVariant = (amount: number) =>
      getAvailableActions('amountEntry', {
        destination: 'mintQuote',
        effectiveAmount: { value: amount, unit: 'sat' },
        unit: 'sat',
        methodContext: createAmountEntryMethodContext(tracker.getContext()),
      }).next.variants?.find((variant) => variant.id === 'onchain');

    expect(tracker.getContext().mintMethodCapabilities?.[MINT2]?.outsideAccount).toBe(true);
    expect(onchainVariant(1)).toMatchObject({ available: false, reason: 'Minimum 10,000 sat' });
    expect(onchainVariant(10_000)?.available).toBe(true);
    // The test mint's balance is not this account's money either.
    expect(tracker.getContext().mintBalances[MINT2]).toBe(0);

    // The split is read live: on the testnut account the sides swap.
    testnutAccount = true;
    expect(tracker.getContext().mintMethodCapabilities?.[MINT1]?.outsideAccount).toBe(true);
    expect(onchainVariant(1)?.available).toBe(true);

    tracker.dispose();
  });

  it('lists per-unit totals for the active account only', async () => {
    // MINT2 is a testnut mint holding the same units as the real MINT1. The
    // NFC funded check and its unit switch read these totals, so test ecash
    // must not make a real account look funded (or the reverse).
    mockManager.manager.wallet.balances.byMintAndUnit.mockResolvedValue({
      [MINT1]: {
        sat: { spendable: 1000, reserved: 0, total: 1000 },
        usd: { spendable: 250, reserved: 0, total: 250 },
      },
      [MINT2]: {
        sat: { spendable: 21_000, reserved: 0, total: 21_000 },
        usd: { spendable: 9_000, reserved: 0, total: 9_000 },
      },
    });
    let testnutAccount = false;
    const tracker = createWalletContextTracker(mockManager.manager, {
      isTestnutMint: (mintUrl) => mintUrl === MINT2,
      isTestnutAccount: () => testnutAccount,
    });
    await settle();
    await tracker.refresh();

    expect(tracker.getContext().unitBalances).toEqual({
      sat: { [MINT1]: 1000 },
      usd: { [MINT1]: 250 },
    });

    // Read live, like the rest of the split.
    testnutAccount = true;
    expect(tracker.getContext().unitBalances).toEqual({
      sat: { [MINT2]: 21_000 },
      usd: { [MINT2]: 9_000 },
    });

    tracker.dispose();
  });

  it('refreshes on Manager proofs:saved event', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);
    await tracker.refresh();

    // Change the mock data
    mockManager.manager.wallet.balances.byMintAndUnit.mockResolvedValue({
      [MINT1]: { sat: { spendable: 2000, reserved: 0, total: 2000 } },
      [MINT2]: { sat: { spendable: 500, reserved: 0, total: 500 } },
    });

    // Trigger Manager event
    mockManager.emit('proofs:saved', {});

    // Wait for async refresh
    await settle();

    expect(tracker.getContext().mintBalances[MINT1]).toBe(2000);

    tracker.dispose();
  });

  it('subscribes to all expected Manager events', () => {
    const tracker = createWalletContextTracker(mockManager.manager);
    const events = mockManager.manager.on.mock.calls.map((c: any[]) => c[0]);

    expect(events).toContain('proofs:saved');
    expect(events).toContain('proofs:state-changed');
    expect(events).toContain('proofs:deleted');
    expect(events).toContain('proofs:reserved');
    expect(events).toContain('proofs:released');
    expect(events).toContain('mint:added');
    expect(events).toContain('mint:trusted');
    expect(events).toContain('mint:untrusted');

    tracker.dispose();
  });

  it('dispose removes all event subscriptions', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);

    // Wait for constructor's auto-refresh to settle
    await settle();

    tracker.dispose();

    // Change mock data — should not affect context since disposed
    mockManager.manager.wallet.balances.byMintAndUnit.mockResolvedValue({
      [MINT1]: { sat: { spendable: 9999, reserved: 0, total: 9999 } },
      [MINT2]: { sat: { spendable: 9999, reserved: 0, total: 9999 } },
    });

    const listener = vi.fn();
    tracker.subscribe(listener);
    mockManager.emit('proofs:saved', {});

    await settle();

    // Listener should not be called — event handlers were unsubscribed
    expect(listener).not.toHaveBeenCalled();
  });

  it('debounces concurrent refreshes', async () => {
    const tracker = createWalletContextTracker(mockManager.manager);

    // Wait for initial auto-refresh
    await settle();

    const callCountBefore = mockManager.manager.mint.getAllTrustedMints.mock.calls.length;

    // Trigger multiple events rapidly
    mockManager.emit('proofs:saved', {});
    mockManager.emit('proofs:saved', {});
    mockManager.emit('proofs:saved', {});

    await settle(100);

    const callCountAfter = mockManager.manager.mint.getAllTrustedMints.mock.calls.length;
    // Should have at most 2 additional calls (one active + one pending), not 3
    expect(callCountAfter - callCountBefore).toBeLessThanOrEqual(2);

    tracker.dispose();
  });
});
