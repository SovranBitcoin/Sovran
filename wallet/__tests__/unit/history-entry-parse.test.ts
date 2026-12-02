import { describe, expect, it } from 'vitest';

import { parseHistoryEntryOnce } from '../../src/operations/historyEntry';

describe('parseHistoryEntryOnce', () => {
  it('keeps every field of a valid entry', () => {
    const entry = {
      id: 'h1',
      type: 'send',
      amount: 21,
      metadata: { memo: 'hi' },
      mintUrl: 'https://mint.example.com',
      token: { proofs: [] },
    };
    expect(parseHistoryEntryOnce(JSON.stringify(entry))).toEqual(entry);
  });

  it('accepts a serialized coco Amount string', () => {
    expect(
      parseHistoryEntryOnce(JSON.stringify({ id: 'h1', amount: '21' }))?.amount,
    ).toBe('21');
  });

  // Coco writes operationId as a string or leaves it out. A row whose field is
  // anything else keeps the rest of the entry and loses only that field, so a
  // caller never reads a number where it expects an operation id.
  it('drops an operationId that is not a string, keeping the token', () => {
    const token = { mint: 'https://m', unit: 'sat', proofs: [{ id: '00', amount: 1, C: 'c', secret: 's' }] };
    const parsed = parseHistoryEntryOnce(
      JSON.stringify({ id: 'h1', type: 'send', operationId: 5, mintUrl: 'https://m', token }),
    );
    expect(parsed).toEqual({ id: 'h1', type: 'send', mintUrl: 'https://m', token });
    expect(parsed?.operationId).toBeUndefined();
  });

  it('drops a token that is not an object', () => {
    const parsed = parseHistoryEntryOnce(
      JSON.stringify({ id: 'h1', type: 'send', operationId: 'op', token: 'cashuA' }),
    );
    expect(parsed).toEqual({ id: 'h1', type: 'send', operationId: 'op' });
  });

  it.each([null, undefined, '', 'not json', '[]', '"x"', '{"id":5}'])(
    'returns null for %j',
    (raw) => {
      expect(parseHistoryEntryOnce(raw)).toBeNull();
    },
  );
});
