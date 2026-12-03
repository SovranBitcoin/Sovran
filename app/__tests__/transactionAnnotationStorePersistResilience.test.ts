/**
 * @jest-environment node
 *
 * A single poisoned annotation entry must degrade locally. The shared persist
 * merge rejects the entire blob when this schema fails, which is exactly how a
 * pre-hashing `raw:<full-token>` key (>1kB, over the 256-char key cap) used to
 * silently erase every transaction annotation — scan sources, counterparties,
 * P2PK locks, distributions, locations, swap groupings — on the next launch.
 */

import { persistRegistry } from '@/shared/lib/persist/persistConfig';
import {
  linkTransactionAnnotation,
  setTransactionAnnotation,
  useTransactionAnnotationStore,
} from '@/shared/stores/profile/transactionAnnotationStore';

jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));

jest.mock('@/shared/lib/logger', () => ({
  storeLog: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
  redactError: (error: unknown) => error,
}));

function annotationSchema() {
  const entry = persistRegistry.find(
    (candidate) => candidate.name === 'transaction-annotation-store'
  );
  if (!entry) throw new Error('transaction-annotation-store missing from persistRegistry');
  return entry.schema;
}

describe('transactionAnnotationStore persistence', () => {
  it('drops a poisoned over-length raw key without rejecting the valid annotations', () => {
    const poisonedKey = `raw:${'cashubo2f'.repeat(150)}`;
    expect(poisonedKey.length).toBeGreaterThan(256);

    const parsed = annotationSchema().parse({
      annotations: {
        [poisonedKey]: { 'scan.method': 'paste' },
        'id:receive:1udIEOJSWCTuVPB083ecbA': { 'scan.method': 'paste' },
        'op:1udIEOJSWCTuVPB083ecbA': { 'counterparty.pubkey': 'ab'.repeat(32) },
        'quote:some-quote': { 'distribution.kind': 'copied' },
      },
    }) as { annotations: Record<string, Record<string, string>> };

    expect(parsed.annotations).toEqual({
      'id:receive:1udIEOJSWCTuVPB083ecbA': { 'scan.method': 'paste' },
      'op:1udIEOJSWCTuVPB083ecbA': { 'counterparty.pubkey': 'ab'.repeat(32) },
      'quote:some-quote': { 'distribution.kind': 'copied' },
    });
  });

  it.each(['cashuA', 'cashuB'])(
    'retains a released %s key and value longer than current limits without copying its text',
    (prefix) => {
      const token = prefix + 'a'.repeat(20_000);
      const key = 'raw:' + token;
      const saved = { annotations: { [key]: { scanMethod: 'qr', scanRaw: token } } };
      expect(annotationSchema().parse(saved)).toEqual(saved);
      useTransactionAnnotationStore.setState(saved);
      linkTransactionAnnotation(key, 'id:linked');
      expect(useTransactionAnnotationStore.getState().annotations['id:linked']).toEqual({
        scanMethod: 'qr',
      });
    }
  );

  it('drops an entry whose record is malformed without rejecting its siblings', () => {
    const parsed = annotationSchema().parse({
      annotations: {
        'id:good': { 'scan.method': 'paste' },
        'id:bad-record': { nested: { not: 'a-string' } },
      },
    }) as { annotations: Record<string, Record<string, string>> };

    expect(parsed.annotations).toEqual({
      'id:good': { 'scan.method': 'paste' },
    });
  });

  // The read schema refuses a value over 16,384 characters, and a refused value
  // costs its whole record. What is written must be what the next launch keeps.
  it('keeps a transaction record whose scan was 20,000 characters across a relaunch', () => {
    const key = 'id:receive:oversized-scan';
    setTransactionAnnotation(key, {
      scan: { method: 'paste', raw: `creqA${'x'.repeat(20_000)}`, inputType: 'paymentRequest' },
    });
    setTransactionAnnotation(key, { location: { lat: 51.5, lng: -0.12 } });

    const saved = JSON.parse(
      JSON.stringify({ annotations: useTransactionAnnotationStore.getState().annotations })
    ) as unknown;
    const reread = annotationSchema().parse(saved) as {
      annotations: Record<string, Record<string, string>>;
    };

    expect(reread.annotations[key]).toEqual({
      scanMethod: 'paste',
      scanInputType: 'paymentRequest',
      geoLat: '51.5',
      geoLng: '-0.12',
    });
  });

  // Releases up to 0.1.3 saved a scanned token's text under its raw key. A
  // rescan after upgrading adds no text, but the old field is still there.
  it("does not copy a token's text saved by an older build onto the new transaction", () => {
    const token = 'cashuBo2FteBtodHRwczovL21pbnQuZXhhbXBsZS5jb20';
    const rawKey = 'raw:legacy-token-scan';
    useTransactionAnnotationStore.setState({
      annotations: {
        [rawKey]: { scanMethod: 'qr', scanRaw: token, scanOptionKinds: '["ecashToken"]' },
      },
    });
    setTransactionAnnotation(rawKey, {
      scan: { method: 'paste', optionKinds: ['ecashToken'], inputType: 'cashu' },
    });

    linkTransactionAnnotation(rawKey, 'id:claimed');

    const { annotations } = useTransactionAnnotationStore.getState();
    expect(annotations['id:claimed']).toEqual({
      scanMethod: 'paste',
      scanOptionKinds: '["ecashToken"]',
      scanInputType: 'cashu',
    });
    // What is already saved is left as it is.
    expect(annotations[rawKey]?.scanRaw).toBe(token);
  });

  it('still copies the text of a scan that holds no token', () => {
    const rawKey = 'raw:invoice-scan';
    setTransactionAnnotation(rawKey, {
      scan: { method: 'qr', raw: 'lnbc1invoice', optionKinds: ['lightningInvoice'] },
    });
    linkTransactionAnnotation(rawKey, 'id:paid');
    expect(useTransactionAnnotationStore.getState().annotations['id:paid']).toEqual({
      scanMethod: 'qr',
      scanRaw: 'lnbc1invoice',
      scanOptionKinds: '["lightningInvoice"]',
    });
  });
});
