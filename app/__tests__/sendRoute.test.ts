import { sendRouteOf } from '@/shared/stores/runtime/sendRoute';

const nearby = {
  peerID: 'peer-1',
  nickname: 'Bob',
  hasDirectLink: true,
  lastSeen: 0,
};
const contact = { pubkey: 'a'.repeat(64), delivery: 'nip17' as const };
const toContact = { recipientPubkey: contact.pubkey };
const toNobody = { recipientPubkey: undefined };

describe('sendRouteOf', () => {
  it('hands the token over on screen when no recipient was chosen', () => {
    expect(sendRouteOf({ nearby: null, contact: null, ...toNobody })).toEqual({ kind: 'handOff' });
  });

  it('messages a contact the send was addressed to', () => {
    expect(sendRouteOf({ nearby: null, contact, ...toContact })).toEqual({
      kind: 'contact',
      target: contact,
    });
  });

  // A contact picked for an earlier send and left armed is not this send's.
  it('does not message an armed contact the send does not name', () => {
    expect(sendRouteOf({ nearby: null, contact, ...toNobody })).toEqual({ kind: 'handOff' });
    expect(sendRouteOf({ nearby: null, contact, recipientPubkey: 'b'.repeat(64) })).toEqual({
      kind: 'handOff',
    });
  });

  it('reads the two keys alike whatever their letter case', () => {
    expect(
      sendRouteOf({ nearby: null, contact, recipientPubkey: contact.pubkey.toUpperCase() }).kind
    ).toBe('contact');
  });

  it('sends to a nearby recipient over the mesh', () => {
    expect(sendRouteOf({ nearby, contact: null, ...toNobody })).toEqual({
      kind: 'nearby',
      recipient: nearby,
    });
  });

  it('prefers the nearby recipient when both are somehow set', () => {
    expect(sendRouteOf({ nearby, contact, ...toContact }).kind).toBe('nearby');
  });
});
