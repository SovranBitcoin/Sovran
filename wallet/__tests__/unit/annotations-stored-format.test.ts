/**
 * What an annotation looks like on disk. Installed wallets hold these keys and
 * values: a change here is a change to saved data.
 */
import { describe, expect, it } from 'vitest';

import {
  decodeAnnotation,
  encodeAnnotation,
  type TransactionAnnotation,
} from '../../src/annotations';

const FULL: TransactionAnnotation = {
  counterparty: {
    pubkey: 'pk',
    displayName: 'Alex',
    avatarUrl: 'https://a.example/x.png',
    nip05: 'alex@a.example',
    direction: 'sender',
  },
  scan: {
    method: 'qr',
    raw: 'lnbc1',
    container: 'bip321',
    optionKinds: ['ecashToken', 'lightningInvoice'],
    inputType: 'invoice',
  },
  lock: {
    type: 'p2pk',
    pubkey: '02aa',
    direction: 'incoming',
    pubkeys: ['02aa', '02bb'],
    refundKeys: ['02cc'],
    requiredSignatures: 2,
    locktime: 1_700_000_000,
    refundRequiredSignatures: 1,
    sigFlag: 'SIG_ALL',
  },
  distribution: { source: 'airdrop' },
  location: { lat: 51.5, lng: -0.12 },
  ai: { groupId: 'g', role: 'change', sessionId: 's', messageId: 'm', model: 'x' },
  swap: { groupId: 'g', role: 'melt', chainId: 'c', hopIndex: 0 },
  creqCustomization: { p2pkLock: false, excludedMints: [] },
  paymentRequest: { role: 'payee', requestId: 'r', transport: 'inband' },
  onchainMelt: {
    outpoint: 'tx:0',
    outpointSource: 'heuristic',
    feeIndex: 0,
    feeReserveSats: 900,
    effectiveFeeSats: 300,
    settledOffchain: true,
    address: 'bc1q',
    amountSats: 21,
    accelerated: true,
  },
  zap: {
    eventId: 'e',
    eventKind: 1,
    authorPubkey: 'a',
    authorName: 'Author',
    authorAvatarUrl: 'https://a.example/y.png',
    contentPreview: 'gm',
    emoji: '🤙',
    comment: 'nice',
    receiptKind: 'nip57',
  },
};

const STORED = {
  counterpartyPubkey: 'pk',
  counterpartyDisplayName: 'Alex',
  counterpartyAvatarUrl: 'https://a.example/x.png',
  counterpartyNip05: 'alex@a.example',
  counterpartyDirection: 'sender',
  scanMethod: 'qr',
  scanRaw: 'lnbc1',
  scanContainer: 'bip321',
  scanOptionKinds: '["ecashToken","lightningInvoice"]',
  scanInputType: 'invoice',
  lockType: 'p2pk',
  lockPubkey: '02aa',
  lockDirection: 'incoming',
  lockPubkeys: '["02aa","02bb"]',
  lockRefundKeys: '["02cc"]',
  lockRequiredSigs: '2',
  lockLocktime: '1700000000',
  lockRefundRequiredSigs: '1',
  lockSigFlag: 'SIG_ALL',
  distributionSource: 'airdrop',
  geoLat: '51.5',
  geoLng: '-0.12',
  aiGroupId: 'g',
  aiRole: 'change',
  aiSessionId: 's',
  aiMessageId: 'm',
  aiModel: 'x',
  swapGroupId: 'g',
  swapRole: 'melt',
  swapChainId: 'c',
  swapHopIndex: '0',
  creqP2pkLock: '0',
  creqExcludedMints: '[]',
  paymentRequestRole: 'payee',
  paymentRequestId: 'r',
  paymentRequestTransport: 'inband',
  onchainOutpoint: 'tx:0',
  onchainOutpointSource: 'heuristic',
  onchainFeeIndex: '0',
  onchainFeeReserveSats: '900',
  onchainEffectiveFeeSats: '300',
  onchainSettledOffchain: '1',
  onchainAddress: 'bc1q',
  onchainAmountSats: '21',
  onchainAccelerated: '1',
  zapEventId: 'e',
  zapEventKind: '1',
  zapAuthorPubkey: 'a',
  zapAuthorName: 'Author',
  zapAuthorAvatarUrl: 'https://a.example/y.png',
  zapContentPreview: 'gm',
  zapEmoji: '🤙',
  zapComment: 'nice',
  zapReceiptKind: 'nip57',
};

describe('the stored form of an annotation', () => {
  it('writes every field under its key', () => {
    expect(encodeAnnotation(FULL)).toEqual(STORED);
  });

  it('reads every field back', () => {
    expect(decodeAnnotation(STORED)).toEqual(FULL);
  });

  it('writes nothing for an absent, empty or unreadable value', () => {
    expect(
      encodeAnnotation({
        counterparty: { pubkey: '' },
        scan: { optionKinds: [] },
        lock: { pubkeys: [], locktime: Number.NaN },
        location: { lat: 1, lng: Number.NaN },
        onchainMelt: { settledOffchain: false, accelerated: false },
      }),
    ).toEqual({});
  });

  it('keeps an empty refund list, which is not an absent one', () => {
    expect(encodeAnnotation({ lock: { refundKeys: [] } })).toEqual({ lockRefundKeys: '[]' });
    expect(decodeAnnotation({ lockRefundKeys: '[]' })).toEqual({ lock: { refundKeys: [] } });
  });

  it('still reports a lock whose type it does not know', () => {
    expect(decodeAnnotation({ lockType: 'htlc' })).toEqual({ lock: {} });
  });

  it('reads a value it cannot use as absent', () => {
    expect(
      decodeAnnotation({
        counterpartyDirection: 'sideways',
        scanOptionKinds: '{"not":"a list"}',
        lockPubkeys: '[1]',
        lockLocktime: 'soon',
        swapHopIndex: '',
        geoLat: '51.5',
        onchainSettledOffchain: '0',
        paymentRequestTransport: 'pigeon',
        zapReceiptKind: 'other',
      }),
    ).toEqual({});
  });
});
