/**
 * @jest-environment node
 */

import {
  describeSendDelivery,
  requestCarrierOf,
  scanHandOverSentence,
  type SendCarrier,
} from '@/features/send/lib/sendDelivery';

const CARRIERS: SendCarrier[] = ['scan', 'bluetooth', 'nostr', 'server'];
const EXACT = [true, false, null] as const;

const base = {
  destination: 'sendEcash',
  lockMode: 'optional',
  locked: false,
  recipientName: 'Alice',
  canSendOffline: null,
  carrier: 'scan',
} as const;

describe('describeSendDelivery', () => {
  it('says nothing for a payment that is not ecash', () => {
    expect(describeSendDelivery({ ...base, destination: 'meltQuote', lockMode: 'hidden' })).toBe(
      null
    );
  });

  // Every combination of lock, carrier and exactness, against the one rule.
  describe.each([true, false])('locked: %s', (locked) => {
    describe.each(CARRIERS)('carried by %s', (carrier) => {
      it.each(EXACT)('held exactly: %s', (canSendOffline) => {
        const delivery = describeSendDelivery({ ...base, locked, carrier, canSendOffline })!;
        const carrierOffline = carrier === 'scan' || carrier === 'bluetooth';

        expect(delivery.lock).toBe(locked ? 'locked' : 'unlocked');
        expect(delivery.carrier).toBe(carrier);
        // A lock is a swap, whatever proofs are held.
        expect(delivery.needsMint).toBe(
          locked ? true : canSendOffline === null ? null : !canSendOffline
        );
        const offline = !locked && canSendOffline === true && carrierOffline;
        const unknown = !locked && canSendOffline === null && carrierOffline;
        expect(delivery.network).toBe(offline ? 'not-needed' : unknown ? 'unknown' : 'needed');
      });
    });
  });

  it('says the notes are unavailable instead of guessing whether the mint is needed', () => {
    // Even with a stale "exact" from the keypad: nothing is known about the notes.
    const delivery = describeSendDelivery({
      ...base,
      canSendOffline: true,
      notesUnavailable: true,
    })!;
    expect(delivery.headline).toBe('Notes unavailable');
    expect(delivery.needsMint).toBe(null);
    expect(delivery.network).toBe('unknown');
    expect(delivery.caution).toBe(
      'Notes unavailable. The wallet could not read its notes at this mint.'
    );
    expect(delivery.detail).toBe(
      'The wallet could not read its notes at this mint. Alice scans the QR code or taps by NFC.'
    );
  });

  it('has no caution when the notes were read, or when a lock makes them beside the point', () => {
    expect(describeSendDelivery({ ...base, canSendOffline: true })!.caution).toBeUndefined();
    const locked = describeSendDelivery({
      ...base,
      lockMode: 'required',
      locked: true,
      notesUnavailable: true,
    })!;
    expect(locked.caution).toBeUndefined();
    expect(locked.headline).toBe('Locked to Alice · needs internet');
  });

  it('is never offline when locked, even over Bluetooth with exact proofs', () => {
    const delivery = describeSendDelivery({
      ...base,
      lockMode: 'required',
      locked: true,
      carrier: 'bluetooth',
      canSendOffline: true,
    })!;
    expect(delivery.network).toBe('needed');
    expect(delivery.headline).toBe('Locked to Alice · needs internet');
    expect(delivery.detail).toBe('The mint applies the lock. Sent to Alice over Bluetooth.');
  });

  it('is never offline to a contact, even unlocked with exact proofs', () => {
    const delivery = describeSendDelivery({ ...base, carrier: 'nostr', canSendOffline: true })!;
    expect(delivery).toMatchObject({ needsMint: false, network: 'needed' });
    expect(delivery.detail).toBe('Sent to Alice over Nostr.');
  });

  it('needs nothing but the two phones for an exact, unlocked amount shown to scan', () => {
    const delivery = describeSendDelivery({ ...base, recipientName: null, canSendOffline: true })!;
    expect(delivery).toMatchObject({ network: 'not-needed', headline: 'No internet needed' });
    expect(delivery.detail).toBe('They scan the QR code or tap by NFC.');
  });

  it('names the mint when the amount has to be made', () => {
    expect(describeSendDelivery({ ...base, canSendOffline: false })!.detail).toBe(
      'The mint makes this amount. Alice scans the QR code or taps by NFC.'
    );
  });

  it('words a payment request as the request, not a person', () => {
    const delivery = describeSendDelivery({
      ...base,
      destination: 'paymentRequest',
      lockMode: 'request',
      locked: true,
      recipientName: null,
      carrier: 'nostr',
    })!;
    expect(delivery.headline).toBe('Locked by the request · needs internet');
  });
});

describe('requestCarrierOf', () => {
  it('follows where the wallet says the request is delivered', () => {
    expect(requestCarrierOf({ via: 'handOver' })).toBe('scan');
    expect(requestCarrierOf({ via: 'post', host: 'pay.example.com' })).toBe('server');
    expect(requestCarrierOf({ via: 'nostr', transport: { type: 'nostr', target: 'npub1x' } })).toBe(
      'nostr'
    );
  });

  it('names the host a request is posted to', () => {
    const posted = { ...base, destination: 'paymentRequest', carrier: 'server' } as const;
    expect(describeSendDelivery({ ...posted, serverHost: 'pay.example.com' })!.detail).toBe(
      'Sent to pay.example.com.'
    );
    expect(describeSendDelivery(posted)!.detail).toBe("Sent to the requester's server.");
  });
});

describe('scanHandOverSentence', () => {
  it('is the sentence the amount screen uses for a token shown on screen', () => {
    expect(scanHandOverSentence(null)).toBe('They scan the QR code or tap by NFC.');
    expect(scanHandOverSentence('Alice')).toBe('Alice scans the QR code or taps by NFC.');
  });
});
