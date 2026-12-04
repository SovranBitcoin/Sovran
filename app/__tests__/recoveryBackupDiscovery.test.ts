/**
 * @jest-environment node
 *
 * "Search all mints" in recovery: the NUT-27 backup's mints come first, then
 * the directory's audited mints, de-duplicated; the seed copy is always
 * zeroed; offline relays, no backup or no seed leave just the audited list;
 * and an abort settles with nothing.
 */
import { mnemonicToSeedSync } from '@scure/bip39';
import { ok } from 'neverthrow';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';

import type { DiscoverMint, discoverMints } from '@/shared/lib/apiClient';
import {
  discoverRecoveryMintUrls,
  relayEventsReader,
} from '@/features/settings/lib/recoveryDiscovery';
import {
  deriveMintBackupKeys,
  encodeMintBackupEvent,
  mintBackupFilter,
} from '@/shared/lib/cashu/nut27MintBackup';

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const seed = () => mnemonicToSeedSync(MNEMONIC);

const audited = (urls: string[]) =>
  jest.fn<ReturnType<typeof discoverMints>, Parameters<typeof discoverMints>>(async () =>
    ok({
      mints: urls.map((mintUrl): DiscoverMint => ({
        mintUrl,
        averageScore: null,
        reviewCount: 0,
        hasAudit: true,
        state: 'OK',
      })),
    })
  );

const backupEvent = (mints: string[]) =>
  encodeMintBackupEvent(deriveMintBackupKeys(seed()), { mints }, { createdAtSec: 10 });

/** A backup as another wallet may write it: any list at all, with no limit of ours applied. */
function looseBackupEvent(mints: unknown[]) {
  const keys = deriveMintBackupKeys(seed());
  return finalizeEvent(
    {
      kind: 30078,
      created_at: 10,
      tags: [['d', 'mint-list']],
      content: nip44.v2.encrypt(
        JSON.stringify({ mints }),
        nip44.v2.utils.getConversationKey(keys.privateKey, keys.publicKeyHex)
      ),
    },
    keys.privateKey
  );
}

describe('a backup longer than recovery will search', () => {
  const fromBackup = (mints: unknown[]) =>
    discoverRecoveryMintUrls({
      knownUrls: ['https://known.example'],
      fetchMints: audited([]),
      backup: { readSeed: async () => seed(), fetchEvents: async () => [looseBackupEvent(mints)] },
    });

  it('finds a mint listed after 200 addresses it cannot use', async () => {
    // Plain http, a local host, an address with a port, the wallet's own mint, and repeats.
    const unusable = Array.from(
      { length: 250 },
      (_, i) =>
        [
          `http://plain${i}.example`,
          'https://localhost',
          `https://ported${i}.example:3338`,
          'https://known.example',
          'https://twice.example',
        ][i % 5]
    );

    await expect(fromBackup([...unusable, 'https://funded.example'])).resolves.toEqual([
      'https://twice.example',
      'https://funded.example',
    ]);
  });

  it('does not let already known addresses use up backup admission slots', async () => {
    const knownUrls = Array.from({ length: 205 }, (_, i) => `https://known${i}.example`);
    const result = await discoverRecoveryMintUrls({
      knownUrls,
      fetchMints: audited([]),
      backup: {
        readSeed: async () => seed(),
        fetchEvents: async () => [looseBackupEvent([...knownUrls, 'https://funded.example'])],
      },
    });
    expect(result).toEqual(['https://funded.example']);
  });

  it('still searches no more than 100 of its mints, the first ones listed', async () => {
    const mints = Array.from({ length: 250 }, (_, i) => `https://m${i}.example`);

    await expect(fromBackup(mints)).resolves.toEqual(mints.slice(0, 100));
  });
});

describe('discoverRecoveryMintUrls', () => {
  it('puts backed-up mints ahead of audited ones, without duplicates or known mints', async () => {
    const copy = seed();
    const urls = await discoverRecoveryMintUrls({
      knownUrls: ['https://known.example'],
      fetchMints: audited([
        'https://audited.example',
        'https://BOTH.example/',
        'https://known.example',
      ]),
      backup: {
        readSeed: async () => copy,
        fetchEvents: async () => [backupEvent(['https://mine.example', 'https://both.example'])],
      },
    });
    expect(urls).toEqual([
      'https://mine.example',
      'https://both.example',
      'https://audited.example',
    ]);
    expect(copy.every((byte) => byte === 0)).toBe(true);
  });

  it('zeroes the seed copy when the relay read throws', async () => {
    const copy = seed();
    const urls = await discoverRecoveryMintUrls({
      knownUrls: [],
      fetchMints: audited(['https://audited.example']),
      backup: {
        readSeed: async () => copy,
        fetchEvents: async () => {
          throw new Error('offline');
        },
      },
    });
    expect(urls).toEqual(['https://audited.example']);
    expect(copy.every((byte) => byte === 0)).toBe(true);
  });

  it('falls back to the audited list with no seed, no backup, or a failing seed read', async () => {
    const fetchMints = audited(['https://audited.example']);
    for (const backup of [
      undefined,
      { readSeed: async () => null, fetchEvents: async () => [] },
      { readSeed: async () => seed(), fetchEvents: async () => [] },
      {
        readSeed: async (): Promise<Uint8Array> => {
          throw new Error('locked');
        },
        fetchEvents: async () => [],
      },
    ]) {
      await expect(
        discoverRecoveryMintUrls({ knownUrls: [], fetchMints, backup })
      ).resolves.toEqual(['https://audited.example']);
    }
  });

  it('returns nothing once aborted, and still zeroes the seed', async () => {
    const controller = new AbortController();
    const copy = seed();
    const urls = discoverRecoveryMintUrls({
      knownUrls: [],
      fetchMints: audited(['https://audited.example']),
      backup: {
        readSeed: async () => {
          controller.abort();
          return copy;
        },
        fetchEvents: async () => [backupEvent(['https://mine.example'])],
      },
      signal: controller.signal,
    });
    await expect(urls).resolves.toEqual([]);
    expect(copy.every((byte) => byte === 0)).toBe(true);
  });
});

describe('relayEventsReader', () => {
  const filter = mintBackupFilter('ab'.repeat(32));

  it('reads every configured relay and merges what answered', async () => {
    const queryRelay = jest.fn(async (url: string) => {
      if (url === 'wss://down.example') throw new Error('down');
      return { events: [{ id: url }] };
    });
    const read = relayEventsReader({
      relayUrls: () => ['wss://a.example', 'wss://down.example', 'wss://b.example'],
      queryRelay,
    });
    await expect(read(filter)).resolves.toEqual([
      { id: 'wss://a.example' },
      { id: 'wss://b.example' },
    ]);
    expect(queryRelay).toHaveBeenCalledWith(
      'wss://a.example',
      [filter],
      expect.any(Number),
      expect.any(AbortSignal)
    );
  });

  it('aborts underlying relay queries and settles with nothing when aborted', async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const read = relayEventsReader({
      relayUrls: () => ['wss://slow.example'],
      queryRelay: (_url, _filters, _timeoutMs, signal) => {
        if (signal) signals.push(signal);
        return new Promise(() => {});
      },
    });
    const pending = read(filter, controller.signal);
    controller.abort();
    await expect(pending).resolves.toEqual([]);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  it('does not wait for a silent straggler after another relay answers', async () => {
    jest.useFakeTimers();
    try {
      const stragglerSignals: AbortSignal[] = [];
      const read = relayEventsReader({
        relayUrls: () => ['wss://fast.example', 'wss://silent.example'],
        queryRelay: (url, _filters, _timeoutMs, signal) => {
          if (url === 'wss://fast.example') {
            return Promise.resolve({ events: [{ id: 'from-fast' }], eose: true });
          }
          if (signal) stragglerSignals.push(signal);
          return new Promise(() => {});
        },
      });
      const pending = read(filter);
      await Promise.resolve();
      jest.advanceTimersByTime(800);
      await expect(pending).resolves.toEqual([{ id: 'from-fast' }]);
      expect(stragglerSignals).toHaveLength(1);
      expect(stragglerSignals[0]!.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not let a fast-failing relay cut off a slower live relay with the backup', async () => {
    jest.useFakeTimers();
    try {
      let resolveSlow!: (v: { events: readonly unknown[]; eose: boolean }) => void;
      const slowSignals: AbortSignal[] = [];
      const read = relayEventsReader({
        relayUrls: () => ['wss://dead.example', 'wss://live.example'],
        queryRelay: (url, _filters, _timeoutMs, signal) => {
          if (url === 'wss://dead.example') {
            return Promise.resolve({ events: [], eose: false });
          }
          if (signal) slowSignals.push(signal);
          return new Promise((resolve) => {
            resolveSlow = resolve;
          });
        },
      });
      const pending = read(filter);
      await Promise.resolve();
      // Even after >800ms, the dead relay (eose: false, 0 events) must NOT abort the live relay.
      jest.advanceTimersByTime(1_500);
      expect(slowSignals[0]!.aborted).toBe(false);
      resolveSlow({ events: [{ id: 'from-live' }], eose: true });
      await expect(pending).resolves.toEqual([{ id: 'from-live' }]);
    } finally {
      jest.useRealTimers();
    }
  });
});
