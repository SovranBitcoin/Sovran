/**
 * @jest-environment node
 *
 * NUT-27 mint backup interop: the key a seed derives, the kind 30078
 * `d: mint-list` event, NIP-44 self-encryption, what a hostile relay can and
 * cannot make us read, and recovery's read-only discovery of backed-up mints.
 */
import { mnemonicToSeedSync } from '@scure/bip39';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { fetchBackedUpMintUrls } from '@/features/settings/lib/recoveryDiscovery';
import {
  decodeMintBackupEvent,
  deriveMintBackupKeys,
  encodeMintBackupEvent,
  latestMintBackup,
  mintBackupFilter,
  MINT_BACKUP_KIND,
  type MintBackupKeys,
} from '@/shared/lib/cashu/nut27MintBackup';

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
// Computed independently of this codebase: BIP-39 seed by Node's PBKDF2, then
// Node's SHA-256 of seed || "cashu-mint-backup", then Node's secp256k1 ECDH
// public key (x-only).
const VECTOR = {
  seed: '5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4',
  privateKey: 'a2b87a529208651bbf974186ee4a0c13c1f31e07030de6ebd09ee33559ff97a7',
  publicKey: 'e1c971f6a291628471291a266ab85c6ffd7116c7aab6299a6801ae502f56d69b',
};

const seed = () => mnemonicToSeedSync(MNEMONIC);
const keys = (): MintBackupKeys => deriveMintBackupKeys(seed());
const MINTS = ['https://mint.example.com', 'https://another-mint.org'];

/** A backup event written the way cashu.me's `nostrMintBackup` store writes it. */
function cashuMeStyleEvent(k: MintBackupKeys, mints: string[], createdAt: number) {
  const conversationKey = nip44.v2.utils.getConversationKey(k.privateKey, k.publicKeyHex);
  return finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [
        ['d', 'mint-list'],
        ['client', 'cashu.me'],
      ],
      content: nip44.v2.encrypt(JSON.stringify({ mints, timestamp: createdAt }), conversationKey),
    },
    k.privateKey
  );
}

describe('NUT-27 key derivation', () => {
  it('matches the independently computed vector', () => {
    expect(bytesToHex(seed())).toBe(VECTOR.seed);
    const derived = keys();
    expect(bytesToHex(derived.privateKey)).toBe(VECTOR.privateKey);
    expect(derived.publicKeyHex).toBe(VECTOR.publicKey);
    expect(getPublicKey(hexToBytes(VECTOR.privateKey))).toBe(VECTOR.publicKey);
  });

  it('refuses anything but the 64-byte BIP-39 seed', () => {
    expect(() => deriveMintBackupKeys(new Uint8Array(32))).toThrow(RangeError);
  });

  it('finds the backup by kind, author and d tag', () => {
    expect(mintBackupFilter(VECTOR.publicKey)).toEqual({
      kinds: [30078],
      authors: [VECTOR.publicKey],
      '#d': ['mint-list'],
    });
  });
});

describe('NUT-27 event codec', () => {
  it('writes a kind 30078 mint-list event that round-trips', () => {
    const k = keys();
    const event = encodeMintBackupEvent(
      k,
      { mints: MINTS, timestamp: 1703721600 },
      { createdAtSec: 1703721600, client: 'sovran' }
    );
    expect(event.kind).toBe(MINT_BACKUP_KIND);
    expect(event.pubkey).toBe(VECTOR.publicKey);
    expect(event.tags).toEqual([
      ['d', 'mint-list'],
      ['client', 'sovran'],
    ]);
    expect(event.content).not.toContain('mint.example.com');
    expect(decodeMintBackupEvent(k, event)).toEqual({
      mints: MINTS,
      timestamp: 1703721600,
      createdAtSec: 1703721600,
    });
  });

  it('reads a backup written the way cashu.me writes it', () => {
    const k = keys();
    expect(decodeMintBackupEvent(k, cashuMeStyleEvent(k, MINTS, 1703721600))?.mints).toEqual(MINTS);
  });

  it('accepts a payload without a timestamp', () => {
    const k = keys();
    const conversationKey = nip44.v2.utils.getConversationKey(k.privateKey, k.publicKeyHex);
    const event = finalizeEvent(
      {
        kind: 30078,
        created_at: 5,
        tags: [['d', 'mint-list']],
        content: nip44.v2.encrypt(JSON.stringify({ mints: MINTS }), conversationKey),
      },
      k.privateKey
    );
    expect(decodeMintBackupEvent(k, event)?.mints).toEqual(MINTS);
  });

  describe('rejects what is not this seed’s backup', () => {
    const k = keys();
    const conversationKey = nip44.v2.utils.getConversationKey(k.privateKey, k.publicKeyHex);
    const signed = (content: string, tags: string[][] = [['d', 'mint-list']], kind = 30078) =>
      finalizeEvent({ kind, created_at: 1, tags, content }, k.privateKey);
    const stranger = generateSecretKey();

    it.each([
      ['another kind', signed(nip44.v2.encrypt('{"mints":[]}', conversationKey), undefined, 30079)],
      ['another d tag', signed(nip44.v2.encrypt('{"mints":[]}', conversationKey), [['d', 'x']])],
      ['plaintext content', signed('{"mints":["https://evil.example"]}')],
      ['content that is not JSON', signed(nip44.v2.encrypt('not json', conversationKey))],
      ['mints that are not strings', signed(nip44.v2.encrypt('{"mints":[1,2]}', conversationKey))],
      ['mints that are not a list', signed(nip44.v2.encrypt('{"mints":"x"}', conversationKey))],
      [
        // Signed by the right key, so only the shape check stands before the hash.
        'ten thousand tags',
        signed(nip44.v2.encrypt(JSON.stringify({ mints: MINTS }), conversationKey), [
          ['d', 'mint-list'],
          ...Array.from({ length: 10_000 }, (_, i) => ['t', String(i)]),
        ]),
      ],
      [
        'a tag value longer than any real one',
        signed(nip44.v2.encrypt(JSON.stringify({ mints: MINTS }), conversationKey), [
          ['d', 'mint-list'],
          ['client', 'x'.repeat(2049)],
        ]),
      ],
      [
        'another author',
        finalizeEvent(
          {
            kind: 30078,
            created_at: 1,
            tags: [['d', 'mint-list']],
            content: nip44.v2.encrypt(
              '{"mints":["https://evil.example"]}',
              nip44.v2.utils.getConversationKey(stranger, getPublicKey(stranger))
            ),
          },
          stranger
        ),
      ],
      [
        'a forged signature',
        { ...signed(nip44.v2.encrypt('{"mints":[]}', conversationKey)), sig: '00'.repeat(64) },
      ],
      ['not an event', { kind: 30078 }],
      ['nothing', null],
    ])('%s', (_name, event) => {
      expect(decodeMintBackupEvent(k, event)).toBeNull();
    });
  });

  describe('reads what it can of a backup another wallet wrote loosely', () => {
    const k = keys();
    const conversationKey = nip44.v2.utils.getConversationKey(k.privateKey, k.publicKeyHex);
    const backup = (payload: unknown) =>
      finalizeEvent(
        {
          kind: 30078,
          created_at: 7,
          tags: [['d', 'mint-list']],
          content: nip44.v2.encrypt(JSON.stringify(payload), conversationKey),
        },
        k.privateKey
      );

    it('keeps the valid mints when other entries are empty, too long or not text', () => {
      const mints = ['', MINTS[0], `https://${'x'.repeat(2048)}.example`, 7, null, MINTS[1]];
      expect(decodeMintBackupEvent(k, backup({ mints }))?.mints).toEqual(MINTS);
    });

    it.each([1703721600.5, -1, '1703721600', null])(
      'keeps the mints when the timestamp is %p',
      (timestamp) => {
        expect(decodeMintBackupEvent(k, backup({ mints: MINTS, timestamp }))).toEqual({
          mints: MINTS,
          createdAtSec: 7,
        });
      }
    );

    it('keeps the first 200 distinct usable addresses after junk and aliases', () => {
      const valid = Array.from({ length: 201 }, (_, i) => `https://m${i}.example`);
      const junk = Array(220).fill('http://local.invalid');
      const mints = [...junk, valid[0], valid[0] + '/', ...valid];
      expect(decodeMintBackupEvent(k, backup({ mints }))?.mints).toEqual(valid.slice(0, 200));
    });

    it('still refuses to write a list of more than 200 mints', () => {
      const mints = Array.from({ length: 201 }, (_, i) => `https://m${i}.example`);
      expect(() => encodeMintBackupEvent(k, { mints }, { createdAtSec: 7 })).toThrow();
    });

    it('falls back to an older backup when the newest lists nothing readable', () => {
      const older = cashuMeStyleEvent(k, MINTS, 5);
      expect(latestMintBackup(k, [backup({ mints: [1, ''] }), older])?.mints).toEqual(MINTS);
    });
  });

  describe('bounds the tags before it walks them', () => {
    const k = keys();
    const conversationKey = nip44.v2.utils.getConversationKey(k.privateKey, k.publicKeyHex);
    const content = nip44.v2.encrypt(JSON.stringify({ mints: MINTS }), conversationKey);
    /** `items` as a relay could deliver them, counting each entry that is read. */
    const counted = <T>(items: T[]) => {
      const seen = { reads: 0 };
      const list = new Proxy(items, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) seen.reads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
      return { list, seen };
    };
    // Signed by the right key over these very tags: only the count stands
    // between the event and the parse, the serialising and the hash.
    const signedWith = (tags: string[][]) =>
      finalizeEvent({ kind: 30078, created_at: 1, tags, content }, k.privateKey);

    it('reads the tags of a backup of ordinary size', () => {
      const event = signedWith([
        ['d', 'mint-list'],
        ['client', 'cashu.me'],
      ]);
      const { list, seen } = counted(event.tags);
      expect(decodeMintBackupEvent(k, { ...event, tags: list })?.mints).toEqual(MINTS);
      expect(seen.reads).toBeGreaterThan(0);
    });

    it('turns down ten thousand tags without reading one', () => {
      const event = signedWith([
        ['d', 'mint-list'],
        ...Array.from({ length: 10_000 }, (_, i) => ['t', String(i)]),
      ]);
      const { list, seen } = counted(event.tags);
      expect(decodeMintBackupEvent(k, { ...event, tags: list })).toBeNull();
      expect(seen.reads).toBe(0);
    });

    it('turns down a tag of ten thousand values without reading one', () => {
      const event = signedWith([
        ['d', 'mint-list'],
        Array.from({ length: 10_000 }, (_, i) => String(i)),
      ]);
      const { list, seen } = counted(event.tags[1]!);
      expect(decodeMintBackupEvent(k, { ...event, tags: [event.tags[0], list] })).toBeNull();
      expect(seen.reads).toBe(0);
    });
  });

  it('takes the newest valid backup', () => {
    const k = keys();
    const older = cashuMeStyleEvent(k, ['https://old.example'], 100);
    const newer = cashuMeStyleEvent(k, ['https://new.example'], 200);
    expect(latestMintBackup(k, [newer, older, null])?.mints).toEqual(['https://new.example']);
    expect(latestMintBackup(k, [])).toBeNull();
  });

  it('breaks a created_at tie by the lowest event id, whatever order relays answer in', () => {
    const k = keys();
    const a = cashuMeStyleEvent(k, ['https://a.example'], 300);
    const b = cashuMeStyleEvent(k, ['https://b.example'], 300);
    const expected = a.id < b.id ? ['https://a.example'] : ['https://b.example'];
    expect(latestMintBackup(k, [a, b])?.mints).toEqual(expected);
    expect(latestMintBackup(k, [b, a])?.mints).toEqual(expected);
  });
});

describe('recovery: read-only NUT-27 discovery', () => {
  it('discovers the backed-up mints for the restored seed', async () => {
    const k = keys();
    const fetchEvents = jest.fn(async () => [
      cashuMeStyleEvent(k, [...MINTS, 'https://known.example/', 'http://plain.example'], 10),
    ]);
    await expect(
      fetchBackedUpMintUrls(['https://KNOWN.example'], seed(), fetchEvents)
    ).resolves.toEqual(MINTS);
    expect(fetchEvents).toHaveBeenCalledWith(mintBackupFilter(VECTOR.publicKey), undefined);
  });

  it('admits only public https hosts from a backup', async () => {
    const k = keys();
    const fetchEvents = async () => [
      cashuMeStyleEvent(
        k,
        [
          'https://localhost/x',
          'https://192.168.1.1',
          'https://mint.example:8443',
          'https://user@mint.example',
          'https://mint.onion',
          'https://ok.example/Bitcoin',
        ],
        10
      ),
    ];
    await expect(fetchBackedUpMintUrls([], seed(), fetchEvents)).resolves.toEqual([
      'https://ok.example/Bitcoin',
    ]);
  });

  describe('when the newest backup lists no mint recovery may search', () => {
    const k = keys();
    const FUNDED = 'https://funded.example';
    const older = cashuMeStyleEvent(k, [FUNDED], 10);
    const found = (newest: string[], known: string[] = []) =>
      fetchBackedUpMintUrls(known, seed(), async () => [cashuMeStyleEvent(k, newest, 20), older]);

    it.each([
      ['an empty entry and a mint that is not a URL', ['', 'invalid-url']],
      ['only a mint on this device', ['http://localhost:3338']],
    ])('searches the older backup when it lists %s', async (_name, newest) => {
      await expect(found(newest)).resolves.toEqual([FUNDED]);
    });

    it('keeps to the newest backup when one of its mints may be searched', async () => {
      await expect(found(['invalid-url', 'https://new.example'])).resolves.toEqual([
        'https://new.example',
      ]);
    });

    it('keeps to the newest backup when the wallet already has all its mints', async () => {
      await expect(found(['https://new.example'], ['https://new.example'])).resolves.toEqual([]);
    });

    it('keeps to the newest backup when its list was emptied on purpose', async () => {
      await expect(found([])).resolves.toEqual([]);
    });
  });

  it('finds nothing, without failing, when there is no backup or the read fails', async () => {
    await expect(fetchBackedUpMintUrls([], seed(), async () => [])).resolves.toEqual([]);
    await expect(
      fetchBackedUpMintUrls([], seed(), async () => {
        throw new Error('relays down');
      })
    ).resolves.toEqual([]);
    const controller = new AbortController();
    controller.abort();
    const fetchEvents = jest.fn(async () => []);
    await expect(
      fetchBackedUpMintUrls([], seed(), fetchEvents, controller.signal)
    ).resolves.toEqual([]);
    expect(fetchEvents).not.toHaveBeenCalled();
  });

  it('ignores a backup published under another seed', async () => {
    const otherSeed = mnemonicToSeedSync('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong');
    const other = deriveMintBackupKeys(otherSeed);
    const fetchEvents = async () => [cashuMeStyleEvent(other, ['https://theirs.example'], 10)];
    await expect(fetchBackedUpMintUrls([], seed(), fetchEvents)).resolves.toEqual([]);
  });
});
