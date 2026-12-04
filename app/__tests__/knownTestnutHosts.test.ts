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
    // A fully-qualified name: the trailing dot is the DNS root, the same host.
    'https://testnut.cashu.space.',
    'https://nofees.testnut.cashu.space./path',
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

describe('isKnownTestnutHost cost', () => {
  it('parses a mint URL once, however often it is asked about', () => {
    const RealURL = globalThis.URL;
    const parsed: string[] = [];
    // Counts constructions; delegates so the answers stay real.
    const CountingURL = function (this: unknown, ...args: ConstructorParameters<typeof URL>) {
      parsed.push(String(args[0]));
      return new RealURL(...args);
    } as unknown as typeof URL;
    globalThis.URL = CountingURL;
    try {
      const mintUrl = 'https://mint.example.invalid/Bitcoin';
      for (let i = 0; i < 50; i += 1) expect(isKnownTestnutHost(mintUrl)).toBe(false);
      expect(parsed.filter((value) => value.includes('mint.example.invalid'))).toHaveLength(1);
    } finally {
      globalThis.URL = RealURL;
    }
  });
});
