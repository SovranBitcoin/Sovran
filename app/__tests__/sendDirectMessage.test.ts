/**
 * @jest-environment node
 */

import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { parseNostrRecipient } from 'wallet';

import {
  createDirectMessageSender,
  NoDirectMessageRelaysError,
  PreparedDirectMessageSchema,
  type DirectMessageRelayPool,
} from '@/shared/lib/nostr/sendDirectMessage';

function fakePool(publish: DirectMessageRelayPool['publish'], dmRelays: string[] = []) {
  const close = jest.fn();
  const pool = { publish: jest.fn(publish), close } as unknown as DirectMessageRelayPool;
  const resolveDmRelays = jest.fn(async () => dmRelays);
  const send = createDirectMessageSender({ openPool: () => pool, resolveDmRelays });
  return { send, publishMock: pool.publish as jest.Mock, close, resolveDmRelays };
}

const recipient = getPublicKey(generateSecretKey());

describe('sendDirectMessageToRelays', () => {
  it('publishes one gift wrap to the nprofile relays through the injected pool', async () => {
    const relays = ['wss://a.example', 'wss://b.example'];
    const { send, publishMock, close } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays }),
      message: 'hello',
    });

    expect(publishMock).toHaveBeenCalledTimes(1);
    const [urls, event] = publishMock.mock.calls[0];
    expect(urls).toEqual(relays);
    expect(event.kind).toBe(1059);
    expect(close).toHaveBeenCalledWith(relays);
  });

  it('rejects when every relay rejects', async () => {
    const { send } = fakePool((urls) => urls.map(() => Promise.reject(new Error('blocked'))));
    await expect(
      send({
        senderPrivateKey: generateSecretKey(),
        nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: ['wss://a.example'] }),
        message: 'hello',
      })
    ).rejects.toBeInstanceOf(AggregateError);
  });

  it('does not look up kind:10050 when the nprofile carries hints', async () => {
    const { send, resolveDmRelays } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: ['wss://a.example'] }),
      message: 'hello',
    });

    expect(resolveDmRelays).not.toHaveBeenCalled();
  });

  it("falls back to the recipient's kind:10050 relays when the nprofile has no hints", async () => {
    const dmRelays = ['wss://inbox.example'];
    const { send, publishMock, resolveDmRelays } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      dmRelays
    );

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: [] }),
      message: 'hello',
    });

    expect(resolveDmRelays).toHaveBeenCalledWith(recipient);
    expect(publishMock.mock.calls[0][0]).toEqual(dmRelays);
  });

  // The payee writes the hints, so they are read like any other outside list.
  it('leaves out hints that are not relay urls and sends to the rest', async () => {
    const { send, publishMock, close } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({
        pubkey: recipient,
        relays: ['wss://', 'wss://a.example', 'ftp://files.example', 'wss://a.example'],
      }),
      message: 'hello',
    });

    expect(publishMock.mock.calls[0][0]).toEqual(['wss://a.example']);
    expect(close).toHaveBeenCalledWith(['wss://a.example']);
  });

  it('pays a request that names more relays than one publish carries, on the first of them', async () => {
    const relays = Array.from({ length: 40 }, (_, n) => `wss://r${n}.example`);
    const { send, publishMock } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays }),
      message: 'hello',
    });

    expect(publishMock.mock.calls[0][0]).toEqual(relays.slice(0, 32));
  });

  it("asks the recipient's kind:10050 when no hint is a relay url", async () => {
    const dmRelays = ['wss://inbox.example'];
    const { send, publishMock, resolveDmRelays } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      dmRelays
    );

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({
        pubkey: recipient,
        relays: ['wss://', 'ftp://files.example'],
      }),
      message: 'hello',
    });

    expect(resolveDmRelays).toHaveBeenCalledWith(recipient);
    expect(publishMock.mock.calls[0][0]).toEqual(dmRelays);
  });

  // The wrap is encrypted either way; a plain connection shows who is paid from where.
  it('sends a new payment only to the wss:// hints, leaving out ws:// ones', async () => {
    const { send, publishMock, resolveDmRelays } = fakePool((urls) =>
      urls.map(() => Promise.resolve('ok'))
    );

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({
        pubkey: recipient,
        relays: ['ws://plain.example', 'wss://a.example', 'http://web.example', 'wss://b.example'],
      }),
      message: 'hello',
    });

    expect(publishMock.mock.calls[0][0]).toEqual(['wss://a.example', 'wss://b.example']);
    expect(resolveDmRelays).not.toHaveBeenCalled();
  });

  it('keeps 32 wss:// hints when ws:// ones come first', async () => {
    const secure = Array.from({ length: 40 }, (_, n) => `wss://r${n}.example`);
    const plain = Array.from({ length: 40 }, (_, n) => `ws://p${n}.example`);
    const { send, publishMock } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: [...plain, ...secure] }),
      message: 'hello',
    });

    expect(publishMock.mock.calls[0][0]).toEqual(secure.slice(0, 32));
  });

  it("asks the recipient's kind:10050 when every hint is ws://, and uses only its wss:// relays", async () => {
    const { send, publishMock, resolveDmRelays } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      ['ws://plain-inbox.example', 'wss://inbox.example']
    );

    await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: ['ws://plain.example'] }),
      message: 'hello',
    });

    expect(resolveDmRelays).toHaveBeenCalledWith(recipient);
    expect(publishMock.mock.calls[0][0]).toEqual(['wss://inbox.example']);
  });

  it('refuses, saying why, when the payee can only be reached over ws://', async () => {
    const { send, publishMock } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      ['ws://plain-inbox.example']
    );

    const sent = send({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: ['ws://plain.example'] }),
      message: 'hello',
    });
    await expect(sent).rejects.toBeInstanceOf(NoDirectMessageRelaysError);
    await expect(sent).rejects.toThrow(
      "This contact can only be reached over a connection that isn't secure, so the payment wasn't sent."
    );
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('publishes an envelope saved earlier to the relays it was prepared with, ws:// included', async () => {
    const { send, publishMock } = fakePool((urls) => urls.map(() => Promise.resolve('ok')));
    const prepared = await send.prepare({
      senderPrivateKey: generateSecretKey(),
      nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: ['wss://a.example'] }),
      message: 'hello',
    });
    // As an older release saved it: the schema that reads it back is unchanged.
    const saved = PreparedDirectMessageSchema.parse({
      ...prepared,
      relays: ['ws://plain.example', 'wss://a.example'],
    });

    await send.publish(saved);

    expect(publishMock.mock.calls[0][0]).toEqual(['ws://plain.example', 'wss://a.example']);
  });

  it('refuses to publish when neither the nprofile nor a kind:10050 declares a relay', async () => {
    const { send, publishMock } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      [] // no kind:10050 published
    );

    await expect(
      send({
        senderPrivateKey: generateSecretKey(),
        nprofile: nip19.nprofileEncode({ pubkey: recipient, relays: [] }),
        message: 'hello',
      })
    ).rejects.toBeInstanceOf(NoDirectMessageRelaysError);
    // The proofs must not reach a guessed relay set.
    expect(publishMock).not.toHaveBeenCalled();
  });

  it.each([
    ['npub', () => nip19.npubEncode(recipient)],
    ['hex key', () => recipient],
    // The screens name a `nostr:`-prefixed target's payee, so the sender
    // must reach the same person, not reject the prefix.
    ['nostr:-prefixed npub', () => `nostr:${nip19.npubEncode(recipient)}`],
    ['NOSTR:-prefixed hex key', () => `NOSTR:${recipient}`],
  ])("resolves a bare %s target through the recipient's kind:10050", async (_label, target) => {
    const dmRelays = ['wss://inbox.example'];
    const { send, publishMock, resolveDmRelays } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      dmRelays
    );

    await send({ senderPrivateKey: generateSecretKey(), nprofile: target(), message: 'hello' });

    expect(resolveDmRelays).toHaveBeenCalledWith(recipient);
    expect(publishMock.mock.calls[0][0]).toEqual(dmRelays);
  });

  // One reading of a target for the transport choice, the payee shown and
  // the sender: whatever the wallet's parser names, the sender addresses, and
  // whatever it does not, the sender refuses.
  it.each([
    nip19.npubEncode(recipient),
    `nostr:${nip19.nprofileEncode({ pubkey: recipient, relays: ['wss://r.example'] })}`,
    ` ${recipient.toUpperCase()} `,
    'nprofile1notakey',
    // Decodes, and names no one: one byte, and 32 bytes off the curve.
    'npub14vcr2qpt',
    'cd'.repeat(32),
    `nostr:${nip19.noteEncode('a'.repeat(64))}`,
    '',
  ])('addresses %p exactly when the wallet reads it as a recipient', async (target) => {
    const { send, publishMock } = fakePool(
      (urls) => urls.map(() => Promise.resolve('ok')),
      ['wss://inbox.example']
    );
    const named = parseNostrRecipient(target)?.pubkey;
    const sent = await send({
      senderPrivateKey: generateSecretKey(),
      nprofile: target,
      message: 'hello',
    }).then(
      () => true,
      () => false
    );
    expect(sent).toBe(named !== undefined);
    if (named) {
      expect(named).toBe(recipient);
      expect(publishMock.mock.calls[0][1].tags).toEqual([['p', recipient]]);
    }
  });

  it('rejects a non-recipient input before publishing', async () => {
    const { send, publishMock } = fakePool(() => []);
    await expect(
      send({
        senderPrivateKey: generateSecretKey(),
        nprofile: nip19.noteEncode('a'.repeat(64)),
        message: 'hello',
      })
    ).rejects.toThrow('Invalid nprofile format');
    expect(publishMock).not.toHaveBeenCalled();
  });
});
