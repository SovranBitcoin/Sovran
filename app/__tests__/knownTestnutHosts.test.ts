/**
 * @jest-environment node
 */
import { isKnownTestnutHost } from '@/shared/lib/cashu/knownTestnutHosts';

describe('isKnownTestnutHost', () => {
  it.each([
    'https://testnut.cashu.space',
    'https://TESTNUT.cashu.space/',
    'testnut.cashu.space',
    'https://nofees.testnut.cashu.space/path',
    'http://fake.thesimplekid.dev',
  ])('recognises %s', (mintUrl) => {
    expect(isKnownTestnutHost(mintUrl)).toBe(true);
  });

  it.each([
    'https://mint.minibits.cash/Bitcoin',
    'https://eviltestnut.cashu.space',
    'https://testnut.cashu.space.evil.example',
    'https://example.com/testnut.cashu.space',
    'not a url at all',
    '',
  ])('does not recognise %s', (mintUrl) => {
    expect(isKnownTestnutHost(mintUrl)).toBe(false);
  });
});
