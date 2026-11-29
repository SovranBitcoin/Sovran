import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Manager } from '@cashu/coco-core';

import { defaultChainAdapter } from '../../src/chain';
import { createDefaultOperations } from '../../src/operations/defaultOperations';
import { insertStepsAfter } from '../../src/rebalance';

const TXID = 'ab'.repeat(32);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('transaction status', () => {
  const statusWith = async (status: unknown, tip: string) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async (input: string) =>
      String(input).includes('/blocks/tip/height')
        ? new Response(tip)
        : status === null
          ? new Response('Transaction not found', { status: 404 })
          : Response.json(status),
    );
    const read = defaultChainAdapter.getTransactionStatus(TXID);
    await vi.runAllTimersAsync();
    return await read;
  };

  it('counts the block a transaction is in as its first confirmation', async () => {
    expect(
      await statusWith({ confirmed: true, block_height: 100, block_hash: 'cd'.repeat(32) }, '102'),
    ).toEqual({
      txid: TXID,
      confirmed: true,
      blockHeight: 100,
      blockHash: 'cd'.repeat(32),
      confirmations: 3,
    });
  });

  it('has none in the mempool, and is null while the explorer has not seen it', async () => {
    expect(await statusWith({ confirmed: false }, '102')).toEqual({
      txid: TXID,
      confirmed: false,
      confirmations: 0,
    });
    expect(await statusWith(null, '102')).toBeNull();
  });
});

it.each([true, false])('isMintTrusted answers what Coco says (%s)', async (trusted) => {
  const isTrustedMint = vi.fn().mockResolvedValue(trusted);
  const operations = createDefaultOperations({
    getManager: () => ({ mint: { isTrustedMint } }) as unknown as Manager,
  });
  expect(await operations.isMintTrusted!('https://mint.example')).toBe(trusted);
  expect(isTrustedMint).toHaveBeenCalledWith('https://mint.example');
});

describe('insertStepsAfter', () => {
  const step = (id: string) => ({ id, fromMintUrl: 'a', toMintUrl: 'b', amount: 1 }) as never;
  const ids = (steps: readonly { id: string }[]) => steps.map(({ id }) => id);

  it('places the steps straight after the named one', () => {
    const steps = [step('1'), step('2')] as { id: string }[];
    expect(ids(insertStepsAfter(steps as never, '1', [step('1a'), step('1b')]))).toEqual([
      '1',
      '1a',
      '1b',
      '2',
    ]);
  });

  it('changes nothing when the named step is not there', () => {
    const steps = [step('1')] as { id: string }[];
    expect(ids(insertStepsAfter(steps as never, 'x', [step('y')]))).toEqual(['1']);
  });
});
