/**
 * @jest-environment node
 *
 * The one gate a nearby send starts through, for the radar and for the peer
 * rows on Send and the nearby list.
 */

import { PaymentRequest } from '@cashu/cashu-ts';

import { startNearPaySend } from '@/features/nearPay/lib/startNearPaySend';
import { actionMenuSheet } from '@/shared/lib/popup/popups/actionMenuSheet';
import { cashuP2pkPubkeyFromNostrHex } from '@/shared/lib/protocolIds';
import { useNearPaySessionStore } from '@/shared/stores/runtime/nearPayStore';

jest.mock('@/shared/lib/popup/popups/actionMenuSheet', () => ({ actionMenuSheet: jest.fn() }));

const mockSheet = jest.mocked(actionMenuSheet);
/** The notices shown so far, by the test id of their button. */
const notices = () => mockSheet.mock.calls.map(([config]) => config.buttons[0].testID);
/** Dismisses the notice on screen, as the person would. */
const dismiss = () => mockSheet.mock.calls.at(-1)?.[0].onDismiss?.();

const MINT = 'https://mint.example';
const NOSTR_HEX = 'ab'.repeat(32);
const CREQ = new PaymentRequest(undefined, 'request', undefined, 'sat', [MINT], undefined, false, {
  kind: 'P2PK',
  data: cashuP2pkPubkeyFromNostrHex(NOSTR_HEX),
  tags: [],
}).toEncodedRequest();

const peerNamed = (peerID: string) => ({
  peerID,
  creq: CREQ,
  nostrPubkeyHex: NOSTR_HEX,
  walletCapabilityExpiresAt: Date.now() + 60_000,
  hasDirectLink: true,
  isConnected: true,
});
const session = () => useNearPaySessionStore.getState().active;

/** One tap on a peer, with a start the test settles by hand. */
function tap(
  peerID: string,
  over: { unit?: string; ourMints?: string[]; isOffline?: boolean; expired?: boolean } = {}
) {
  const peer = { ...peerNamed(peerID), ...(over.expired ? { walletCapabilityExpiresAt: 0 } : {}) };
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  const open = jest.fn(() =>
    useNearPaySessionStore
      .getState()
      .start({ peerID, nickname: peerID, hasDirectLink: true, lastSeen: 0 })
  );
  const start = jest.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      })
  );
  const onFailed = jest.fn();
  const done = startNearPaySend({
    peer,
    name: peerID,
    unit: over.unit ?? 'sat',
    ourMints: over.ourMints ?? [MINT],
    isOffline: over.isOffline ?? false,
    open,
    start,
    onFailed,
  });
  return { done, open, start, onFailed, settle: () => settle };
}

beforeEach(() => {
  mockSheet.mockClear();
  useNearPaySessionStore.getState().clear();
});

it('opens the session and starts the send for a peer that can be paid', async () => {
  const alice = tap('alice');
  expect(alice.open).toHaveBeenCalledWith(
    expect.objectContaining({ mode: 'lock', recipientPubkey: NOSTR_HEX, allowedMints: [MINT] })
  );
  expect(session()?.recipient.peerID).toBe('alice');

  alice.settle().resolve();
  await alice.done;

  expect(session()?.recipient.peerID).toBe('alice');
  expect(alice.onFailed).not.toHaveBeenCalled();
  expect(notices()).toEqual([]);
});

it('tells the person when the start fails, and puts the screen back', async () => {
  const alice = tap('alice');

  alice.settle().reject(new Error('machine is gone'));
  await Promise.resolve();
  await Promise.resolve();

  expect(notices()).toEqual(['near-pay-start-failed-ok']);
  expect(session()).toBeNull();
  expect(alice.onFailed).toHaveBeenCalledTimes(1);
  dismiss();
  await expect(alice.done).resolves.toBeUndefined();
});

it('leaves a newer selection alone when an older start fails late', async () => {
  const alice = tap('alice');
  // The radar stays tappable while a start is under way.
  const bob = tap('bob');
  bob.settle().resolve();
  await bob.done;
  expect(session()?.recipient.peerID).toBe('bob');

  alice.settle().reject(new Error('late'));
  await alice.done;

  expect(session()?.recipient.peerID).toBe('bob');
  expect(alice.onFailed).not.toHaveBeenCalled();
  expect(notices()).toEqual([]);
});

it('ignores a second tap on the peer whose start is still under way', async () => {
  const first = tap('alice');
  const opened = session()?.id;
  const second = tap('alice');
  await second.done;

  expect(second.open).not.toHaveBeenCalled();
  expect(second.start).not.toHaveBeenCalled();
  expect(session()?.id).toBe(opened);

  // Once the first start has settled, the peer can be picked again.
  first.settle().resolve();
  await first.done;
  const third = tap('alice');
  expect(third.start).toHaveBeenCalledTimes(1);
  third.settle().resolve();
  await third.done;
});

// Every notice rides the sheet lane, which shows above a route modal.
it.each([
  ['another unit', { unit: 'usd' }, 'near-pay-needs-bitcoin-account-ok'],
  ['no mint in common', { ourMints: ['https://other.example'] }, 'near-pay-no-shared-mint-ok'],
  ['no connection', { isOffline: true }, 'near-pay-needs-connection-ok'],
  ['a peer not verified', { expired: true }, 'near-pay-peer-not-ready-ok'],
])('says why and opens nothing with %s', async (_why, over, testID) => {
  const alice = tap('alice', over);
  dismiss();
  await alice.done;

  expect(notices()).toEqual([testID]);
  expect(alice.open).not.toHaveBeenCalled();
  expect(alice.start).not.toHaveBeenCalled();
  expect(session()).toBeNull();
});
