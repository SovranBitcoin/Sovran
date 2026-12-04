import { Amount, getEncodedToken } from '@cashu/cashu-ts';

import { extractCashuToken } from '@/shared/ui/composed/chat/extractCashuToken';

// Counts the decode attempts the extractor makes.
jest.mock('wallet', () => {
  const actual = jest.requireActual<typeof import('wallet')>('wallet');
  return { ...actual, isValidEcashToken: jest.fn(actual.isValidEcashToken) };
});
const mockIsValidEcashToken = jest.requireMock<{ isValidEcashToken: jest.Mock }>(
  'wallet'
).isValidEcashToken;

const KEYSET_ID = '009a1f293253e41e';
const MINT_URL = 'https://mint.test';

function p2pkProof(amount: number, index: number) {
  return {
    amount: Amount.from(amount),
    id: KEYSET_ID,
    secret: JSON.stringify([
      'P2PK',
      { nonce: index.toString(16).padStart(32, '0'), data: `02${'ab'.repeat(32)}` },
    ]),
    C: `02${'ef'.repeat(32)}`,
  };
}

describe('extractCashuToken with P2PK-locked tokens', () => {
  it('extracts a many-proof locked token larger than the old 5000-char cap', () => {
    // ~25 P2PK proofs × ~150-byte JSON secrets pushes the encoded token well
    // past 5000 chars — the pre-P2PK cap that used to truncate extraction.
    const proofs = Array.from({ length: 25 }, (_, i) => p2pkProof(2 ** (i % 8), i));
    const token = getEncodedToken({ mint: MINT_URL, proofs, unit: 'sat' });
    expect(token.length).toBeGreaterThan(5000);

    expect(extractCashuToken(token)).toBe(token);
  });

  it('extracts a token embedded in surrounding text', () => {
    const token = getEncodedToken({
      mint: MINT_URL,
      proofs: [p2pkProof(4, 1)],
      unit: 'sat',
    });
    expect(extractCashuToken(`here you go ${token} enjoy`)).toBe(token);
  });

  it('finds a token that follows a word that only looks like the start of one', () => {
    const token = getEncodedToken({ mint: MINT_URL, proofs: [p2pkProof(4, 1)], unit: 'sat' });
    expect(extractCashuToken(`cashuB is neat, here: ${token}`)).toBe(token);
    expect(extractCashuToken(`cashuA or cashuB? ${token} enjoy`)).toBe(token);
    expect(extractCashuToken(`cashuBroken\n${token}`)).toBe(token);
  });

  it('finds a token glued to a word that only looks like the start of one', () => {
    const token = getEncodedToken({ mint: MINT_URL, proofs: [p2pkProof(4, 1)], unit: 'sat' });
    expect(extractCashuToken(`cashuB:${token}`)).toBe(token);
    expect(extractCashuToken(`see cashuA,cashuB:${token}`)).toBe(token);
  });

  it('reads a message that is only a token whatever its length', () => {
    // The scan for a token inside text stops at 10,000 characters; a message
    // that is nothing but a many-proof token is read whole.
    const proofs = Array.from({ length: 80 }, (_, i) => p2pkProof(2 ** (i % 8), i));
    const token = getEncodedToken({ mint: MINT_URL, proofs, unit: 'sat' });
    expect(token.length).toBeGreaterThan(10_000);
    expect(extractCashuToken(`\n${token} `)).toBe(token);
  });

  it('returns null when every word that looks like a token is not one', () => {
    expect(extractCashuToken('cashuA cashuB cashuBnope cashuAnope')).toBeNull();
  });

  it('returns null for non-token content', () => {
    expect(extractCashuToken('no tokens here')).toBeNull();
    expect(extractCashuToken('cashuB!!!notvalid')).toBeNull();
  });
});

describe('extractCashuToken on a message built to be slow to read', () => {
  // Each attempt decodes up to 10,000 characters. A message read on a chat
  // screen must not cost more than two full scans (and one read of the whole
  // message), however many words in it look like the start of a token.
  it.each([
    ['one long word full of prefixes', 'cashuB'.repeat(5000)],
    ['many long words that start like a token', `cashuB${'x'.repeat(9994)} `.repeat(20)],
  ])('tries a bounded number of candidates for %s', (_what, content) => {
    mockIsValidEcashToken.mockClear();
    expect(extractCashuToken(content)).toBeNull();
    expect(mockIsValidEcashToken.mock.calls.length).toBeLessThanOrEqual(2 * 10_000 + 1);
  });
});
