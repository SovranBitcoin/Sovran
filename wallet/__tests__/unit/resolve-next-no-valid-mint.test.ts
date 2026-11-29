import { describe, expect, it } from 'vitest';

import { resolveNext } from '../../src/machine/resolveNext';
import { FormattedString } from '../../src/formatting/FormattedString';
import type { FlowContext } from '../../src/machine/types';
import type { ResolvedIntent } from '../../src/types';
import { MINT1, UNTRUSTED_MINT, WALLETS } from '../_harness/fixtures';

const sendEcash = { type: 'sendEcash' } as unknown as ResolvedIntent;
const ctx = (patch: Partial<FlowContext>): FlowContext =>
  ({ unit: 'sat', destination: 'sendEcash', ...patch }) as FlowContext;

describe('resolveNext when no mint can pay', () => {
  it('keeps the reason: nothing is held anywhere', () => {
    expect(resolveNext(sendEcash, ctx({ amount: 100 }), WALLETS.noBalance)).toEqual({
      step: 'error',
      data: { code: 'NO_BALANCE', message: 'No mint with sufficient balance' },
    });
  });

  it('keeps the reason: none of the allowed mints is trusted', () => {
    expect(
      resolveNext(
        sendEcash,
        ctx({ amount: 100, supportedMintUrls: [UNTRUSTED_MINT] }),
        WALLETS.default,
      ),
    ).toEqual({
      step: 'error',
      data: { code: 'NO_VALID_MINT', message: 'No allowed mint is trusted' },
    });
  });

  it('keeps the reason: the allowed mint holds nothing', () => {
    expect(
      resolveNext(
        sendEcash,
        ctx({ amount: 100, supportedMintUrls: [MINT1] }),
        WALLETS.noBalance,
      ),
    ).toEqual({
      step: 'error',
      data: {
        code: 'INSUFFICIENT_BALANCE',
        message: 'Insufficient balance on allowed mints',
      },
    });
  });
});

it('never sends from a mint that is not trusted, whatever it holds', () => {
  const next = resolveNext(sendEcash, ctx({ amount: 100, mintUrl: UNTRUSTED_MINT }), {
    ...WALLETS.default,
    mintBalances: { ...WALLETS.default.mintBalances, [UNTRUSTED_MINT]: 100_000 },
  });
  expect(next.step).toBe('selectMint');
  expect(JSON.stringify(next)).not.toContain(UNTRUSTED_MINT);
});

it('FormattedString keeps the end in start mode', () => {
  const s = new FormattedString('abcdef', 'start');
  expect(s.truncate(2)).toBe('...ef');
  expect(s.truncate(6)).toBe('abcdef');
});
