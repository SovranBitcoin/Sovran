/**
 * @jest-environment node
 *
 * Where the payment inbox reads and listens.
 *
 * A NIP-17 sender delivers a gift wrap to the relays in the RECIPIENT's kind
 * 10050 list, and a NUT-18 payer delivers to the relay hints in the payment
 * request it was shown. The inbox read the app's default relays and nothing
 * else, so ecash sent only where the sender was told to send it never arrived.
 *
 * The real payment inbox, relay tier and relay connection run here against
 * relays that enforce filters; a relay nobody connects to delivers nothing.
 */
import { PaymentRequest, PaymentRequestTransportType } from '@cashu/cashu-ts';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';

import { FilteringRelays, type StoredEvent } from '../../nostr/__tests__/filteringRelay';

import {
  fetchDmEnvelopes,
  subscribeDmEnvelopesLive,
} from '@/features/payments/data/dmEnvelopeClient';
import { paymentRequestRelayHints } from '@/shared/lib/cashu/paymentRequestNostrTransport';
import { DEFAULT_RELAYS } from '@/shared/lib/nostr/outbox/defaults';
import {
  paymentInboxRelays,
  resetPaymentInboxRelaysForTests,
  setPaymentRequestRelays,
} from '@/shared/lib/nostr/paymentInboxRelays';

jest.mock('@/shared/lib/logger', () => {
  const quiet: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  quiet.child = () => quiet;
  return {
    log: quiet,
    nostrLog: quiet,
    paymentLog: quiet,
    cashuLog: quiet,
    monotonicNow: () => Date.now(),
  };
});
jest.mock('@/shared/lib/nostr/giftWrapCache', () => ({ giftWrapCache: {} }));
jest.mock('@/shared/lib/cashu/cocoFeedback', () => ({ reportCocoIssue: jest.fn() }));
jest.mock('@/shared/lib/nostr/outbox/relayListStore', () => ({
  getOwnWriteRelays: () => ['wss://my-write-relay.test'],
}));

const NOW_SEC = 1_800_000_000;
const viewerSecret = generateSecretKey();
const VIEWER = getPublicKey(viewerSecret);
const MY_DM_RELAY = 'wss://my-dm-relay.test';
const relays = new FilteringRelays();

function wrap(label: string, viewer = VIEWER): StoredEvent {
  return finalizeEvent(
    { kind: 1059, created_at: NOW_SEC - 60, tags: [['p', viewer]], content: label },
    generateSecretKey()
  ) as StoredEvent;
}

/** The viewer's kind 10050 list, naming their DM relay. */
function dmRelayList(secret: Uint8Array, urls: string[], createdAt = NOW_SEC - 1000): StoredEvent {
  return finalizeEvent(
    { kind: 10050, created_at: createdAt, tags: urls.map((url) => ['relay', url]), content: '' },
    secret
  ) as StoredEvent;
}

const settle = (ms = 100) => jest.advanceTimersByTimeAsync(ms);
const contacted = (url: string) => relays.at(url).reqs.length > 0;

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = relays.Socket;
});
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: NOW_SEC * 1000 });
  resetPaymentInboxRelaysForTests();
  for (const relay of relays.all()) {
    relay.stored.length = 0;
    relay.reqs.length = 0;
  }
});
afterEach(async () => {
  await jest.advanceTimersByTimeAsync(60_000);
  jest.useRealTimers();
});

describe('the user’s own kind 10050 relays', () => {
  it('a wrap delivered only to the user’s DM relay is received live', async () => {
    // Their list is on the relay they write to; the payer read it and
    // delivered to the one relay it names.
    relays.at('wss://my-write-relay.test').store(dmRelayList(viewerSecret, [MY_DM_RELAY]));
    const paid = wrap('ecash');
    relays.at(MY_DM_RELAY).store(paid);

    const received: string[] = [];
    const stop = subscribeDmEnvelopesLive(VIEWER, (page) =>
      received.push(...page.envelopes.map((envelope) => envelope.id))
    );
    await settle(500);
    expect(paymentInboxRelays.current()).toContain(`${MY_DM_RELAY}/`);
    expect(received).toEqual([paid.id]);
    stop();
  });

  it('and is found by the next read, in full, on that relay', async () => {
    relays.at(DEFAULT_RELAYS[0]!).store(dmRelayList(viewerSecret, [MY_DM_RELAY]));
    const paid = wrap('ecash');
    relays.at(MY_DM_RELAY).store(paid);
    // The first read starts the lookup; the relay is not known yet.
    const first = fetchDmEnvelopes({ viewer: VIEWER });
    await settle(500);
    expect((await first).envelopes).toEqual([]);
    const second = fetchDmEnvelopes({ viewer: VIEWER });
    await settle(500);
    expect((await second).envelopes.map((envelope) => envelope.id)).toEqual([paid.id]);
    expect(relays.at(MY_DM_RELAY).filtersAsked()).toEqual([{ kinds: [4, 1059], '#p': [VIEWER] }]);
  });

  it('a relay list signed by someone else is not the user’s: its relay is never contacted', async () => {
    const attacker = generateSecretKey();
    const forged = { ...dmRelayList(attacker, ['wss://attacker.test']), pubkey: VIEWER };
    for (const url of DEFAULT_RELAYS) relays.at(url).stored.push(forged);
    const stop = subscribeDmEnvelopesLive(VIEWER, () => {});
    await settle(1_000);
    expect(paymentInboxRelays.current()).toEqual(DEFAULT_RELAYS);
    expect(contacted('wss://attacker.test')).toBe(false);
    stop();
  });

  it('the newest list wins, and a relay dropped from it is not in the next read', async () => {
    const home = relays.at(DEFAULT_RELAYS[0]!);
    home.store(
      dmRelayList(viewerSecret, ['wss://old-dm.test'], NOW_SEC - 5_000),
      dmRelayList(viewerSecret, [MY_DM_RELAY], NOW_SEC - 1_000)
    );
    const stop = subscribeDmEnvelopesLive(VIEWER, () => {});
    await settle(500);
    expect(paymentInboxRelays.current()).toEqual([...DEFAULT_RELAYS, `${MY_DM_RELAY}/`]);
    stop();
  });

  it('another account starts from the defaults, not from the last account’s list', async () => {
    relays.at(DEFAULT_RELAYS[0]!).store(dmRelayList(viewerSecret, [MY_DM_RELAY]));
    const stop = subscribeDmEnvelopesLive(VIEWER, () => {});
    await settle(500);
    expect(paymentInboxRelays.current()).toHaveLength(DEFAULT_RELAYS.length + 1);
    stop();
    const other = getPublicKey(generateSecretKey());
    const stopOther = subscribeDmEnvelopesLive(other, () => {});
    expect(paymentInboxRelays.current()).toEqual(DEFAULT_RELAYS);
    stopOther();
  });

  it('is looked up again after half an hour of use, and not before', async () => {
    const home = relays.at(DEFAULT_RELAYS[0]!);
    const lookups = () =>
      home.filtersAsked().filter((filter) => filter.kinds?.includes(10050)).length;
    const first = fetchDmEnvelopes({ viewer: VIEWER });
    await settle(500);
    await first;
    expect(lookups()).toBe(1);
    const soon = fetchDmEnvelopes({ viewer: VIEWER });
    await settle(500);
    await soon;
    expect(lookups()).toBe(1);
    // The user publishes a list from another client meanwhile.
    home.store(dmRelayList(viewerSecret, [MY_DM_RELAY]));
    await settle(31 * 60_000);
    const later = fetchDmEnvelopes({ viewer: VIEWER });
    await settle(500);
    await later;
    expect(lookups()).toBe(2);
    expect(paymentInboxRelays.current()).toContain(`${MY_DM_RELAY}/`);
  });
});

describe('the relays an open payment request names', () => {
  const hinted = 'wss://request-hint.test';

  it('reads the relay hints out of a request’s nprofile', () => {
    const target = nip19.nprofileEncode({ pubkey: VIEWER, relays: [hinted, DEFAULT_RELAYS[0]!] });
    const encoded = new PaymentRequest(
      [{ type: PaymentRequestTransportType.NOSTR, target, tags: [['n', '17']] }],
      'request-1',
      21,
      'sat',
      ['https://mint.example']
    ).toEncodedRequest();
    expect(paymentRequestRelayHints(encoded)).toEqual([hinted, DEFAULT_RELAYS[0]]);
    expect(paymentRequestRelayHints('not a request')).toEqual([]);
    expect(paymentRequestRelayHints(undefined)).toEqual([]);
  });

  it('a reply delivered only to a hinted relay arrives once the request is open', async () => {
    const received: string[] = [];
    const stop = subscribeDmEnvelopesLive(VIEWER, (page) =>
      received.push(...page.envelopes.map((envelope) => envelope.id))
    );
    await settle();
    const paid = wrap('nut18-reply');
    relays.at(hinted).store(paid);
    expect(contacted(hinted)).toBe(false);
    // The request was created by an earlier build with other relay hints.
    setPaymentRequestRelays([hinted]);
    await settle();
    expect(received).toEqual([paid.id]);
    stop();
  });

  it('a default relay named by a request is not given a second spelling or a second socket', () => {
    setPaymentRequestRelays([`${DEFAULT_RELAYS[0]}/`, DEFAULT_RELAYS[1]!.toUpperCase()]);
    expect(paymentInboxRelays.current()).toEqual(DEFAULT_RELAYS);
  });

  it('does not take more than a dozen relays beyond the defaults, whoever names them', () => {
    setPaymentRequestRelays(Array.from({ length: 40 }, (_, index) => `wss://hint-${index}.test`));
    expect(paymentInboxRelays.current()).toHaveLength(DEFAULT_RELAYS.length + 12);
  });

  it('something that is not a websocket url is not a relay', () => {
    setPaymentRequestRelays(['ftp://not-a-relay.test', 'javascript:alert(1)', '']);
    expect(paymentInboxRelays.current()).toEqual(DEFAULT_RELAYS);
  });
});
