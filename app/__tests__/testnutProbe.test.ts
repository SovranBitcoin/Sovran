/* eslint-disable import/first */
/**
 * @jest-environment node
 */

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
}));

const mockFetchJson = jest.fn();
jest.mock('@/shared/lib/apiClient', () => ({
  fetchJson: (...args: unknown[]) => mockFetchJson(...args),
}));

import { err } from 'neverthrow';
import { isKnownTestnutHost, probeMintTestnut } from '@/shared/lib/cashu/testnutProbe';
import { isTestnutMint, useMintTestnutStore } from '@/shared/stores/global/mintTestnutStore';

// Well-formed invoices, one per network, from `wallet/__tests__/unit/bolt11-vectors.test.ts`.
const BODY =
  'pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8';
const MAINNET = `lnbc1${BODY}n8tn4r`;
const TESTNET = `lntb1m1${BODY}746r32`;
const SIGNET = `lntbs1m1${BODY}4fqwe9`;
const REGTEST = `lnbcrt50u1${BODY}nt2jus`;
const REGTEST_NO_AMOUNT = `lnbcrt1${BODY}6lzf9y`;
const SIMNET = `lnsb1m1${BODY}6kn7nl`;

beforeEach(() => {
  mockFetchJson.mockReset();
  useMintTestnutStore.setState({ byMintUrl: {} });
});

describe('isKnownTestnutHost', () => {
  it('recognizes canonical testnut hosts immediately without network calls', () => {
    expect(isKnownTestnutHost('https://testnut.cashu.space')).toBe(true);
    expect(isKnownTestnutHost('https://nofees.testnut.cashu.space/')).toBe(true);
    expect(isKnownTestnutHost('https://mint.minibits.cash/Bitcoin')).toBe(false);
    expect(isTestnutMint('https://testnut.cashu.space')).toBe(true);
    expect(isTestnutMint('https://mint.minibits.cash/Bitcoin')).toBe(false);
  });
});

describe('probeMintTestnut', () => {
  it('returns true immediately for known testnut hosts without fetching', async () => {
    await expect(probeMintTestnut('https://testnut.cashu.space')).resolves.toBe(true);
    expect(mockFetchJson).not.toHaveBeenCalled();
  });

  it('detects a fake-wallet mint whose unpaid quote transitions from UNPAID to PAID', async () => {
    mockFetchJson
      .mockImplementationOnce(async (_url, parse) =>
        parse({
          keysets: [
            { id: '01usd', unit: 'usd', active: true },
            { id: '01sat', unit: 'sat', active: true },
          ],
        })
      )
      .mockImplementationOnce(async (_url, parse) => parse({ quote: 'q-123', state: 'UNPAID' }))
      .mockImplementationOnce(async (_url, parse) => parse({ quote: 'q-123', state: 'PAID' }));

    await expect(
      probeMintTestnut('https://custom-fake.example.com/', { delayMs: 0 })
    ).resolves.toBe(true);
    expect(mockFetchJson).toHaveBeenCalledTimes(3);
    expect(mockFetchJson.mock.calls[1][0]).toBe(
      'https://custom-fake.example.com/v1/mint/quote/bolt11'
    );
    expect(mockFetchJson.mock.calls[2][0]).toBe(
      'https://custom-fake.example.com/v1/mint/quote/bolt11/q-123'
    );
  });

  it.each([
    ['signet', SIGNET],
    ['testnet', TESTNET],
    ['regtest', REGTEST],
    ['simnet', SIMNET],
    ['regtest, written in capitals with no amount', REGTEST_NO_AMOUNT.toUpperCase()],
  ])(
    'knows a mint whose invoice is for %s as a test mint, without waiting',
    async (_n, request) => {
      mockFetchJson
        .mockImplementationOnce(async (_url, parse) =>
          parse({ keysets: [{ id: '01sat', unit: 'sat', active: true }] })
        )
        .mockImplementationOnce(async (_url, parse) =>
          parse({ quote: 'q-test', state: 'UNPAID', request })
        );

      await expect(probeMintTestnut('https://signet.example.com', { delayMs: 0 })).resolves.toBe(
        true
      );
      expect(mockFetchJson).toHaveBeenCalledTimes(2);
    }
  );

  it('does not take a mainnet invoice, or one it cannot read, as a sign of a test mint', async () => {
    for (const request of [
      MAINNET,
      'lnbc10n1pjq8xyzpp5qqqsyqcyq5rqwzqfqypq',
      'lnbc1pjq8xyzpp5qq',
      'nonsense',
      // Not invoices at all: an LNURL, a BOLT 12 offer, and a test prefix with nothing behind it.
      'lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns',
      'lno1pgx9getnwss8vetrw3hhyuckyypwa3eyt44h6txtxquqh7lz5djge4afgfjn7k4rgrkuag0jsd5xvxg',
      'lntbs',
      // A test prefix on something that is not a well-formed invoice.
      'lntb1q',
      `${TESTNET.slice(0, -1)}q`,
    ]) {
      mockFetchJson
        .mockImplementationOnce(async (_url, parse) =>
          parse({ keysets: [{ id: '01sat', unit: 'sat', active: true }] })
        )
        .mockImplementationOnce(async (_url, parse) =>
          parse({ quote: 'q-real', state: 'UNPAID', request })
        )
        .mockImplementationOnce(async (_url, parse) => parse({ quote: 'q-real', state: 'UNPAID' }));
      await expect(probeMintTestnut('https://real.example.com', { delayMs: 0 })).resolves.toBe(
        false
      );
    }
  });

  it('classifies a real mainnet mint whose unpaid quote stays UNPAID as false', async () => {
    mockFetchJson
      .mockImplementationOnce(async (_url, parse) =>
        parse({ keysets: [{ id: '01usd', unit: 'usd', active: true }] })
      )
      .mockImplementationOnce(async (_url, parse) => parse({ quote: 'q-real', state: 'UNPAID' }))
      .mockImplementationOnce(async (_url, parse) => parse({ quote: 'q-real', state: 'UNPAID' }));

    await expect(probeMintTestnut('https://real-usd.example.com', { delayMs: 0 })).resolves.toBe(
      false
    );
    expect(JSON.parse((mockFetchJson.mock.calls[1][3] as { body: string }).body)).toEqual({
      amount: 1,
      unit: 'usd',
    });
  });

  it('returns null when the mint is unreachable so existing verdicts are preserved', async () => {
    mockFetchJson.mockResolvedValue(err(new Error('network down')));
    await expect(
      probeMintTestnut('https://offline.example.com', { delayMs: 0 })
    ).resolves.toBeNull();
  });
});
