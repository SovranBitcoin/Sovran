/**
 * @jest-environment node
 */

/**
 * The wallet core ships with one Bun patch built from two Coco source commits.
 *
 * It used to carry a patch that let a P2PK send be reclaimed with a refund
 * key. Upstream says such a send cannot be reclaimed, the patch had never run
 * against a mint, and code that swaps proofs inside the wallet core is not
 * something to carry on our own word. The app now withholds what the core
 * cannot do (`wallet/src/p2pk/reclaimGate.ts`) instead of changing the core.
 *
 * The source patches cover offline exact sends (ADR 0019, cashubtc/coco#533)
 * and NUT-18 delivery over HTTP. See `app/patches/sources/coco-core/`.
 *
 * This fails if any other patch arrives, or if that one reaches further: the
 * patch file and every file it leaves installed are pinned by their SHA-256.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { dirname, resolve } from 'path';

// The package's exports map hides its files from `require.resolve`, and the
// workspace hoists it, so look in both places the installer may have put it.
const CANDIDATES = [
  resolve(__dirname, '..', 'node_modules', '@cashu', 'coco-core', 'dist', 'index.js'),
  resolve(__dirname, '..', '..', 'node_modules', '@cashu', 'coco-core', 'dist', 'index.js'),
];
const bundlePath = CANDIDATES.find((candidate) => existsSync(candidate));
const bundle = bundlePath ? readFileSync(bundlePath, 'utf8') : '';

const COCO_VERSION = '0.0.0-nightly-20261120132306-58abfae';
const COCO_CORE_PATCH = `@cashu+coco-core+${COCO_VERSION}.patch`;
const PATCHES_DIR = resolve(__dirname, '..', 'patches');

/**
 * The patch as reviewed, and each file it changes as Bun leaves it installed.
 * A string check cannot tell a working offline branch from a disabled one;
 * these can. They change only when the patch is rebuilt from its source
 * commits: step 4 of "Rebuild" in app/patches/README.coco-offline-send.md.
 */
const PATCH_SHA256 = '262215633766bb352892d3bd79694b25ff0dca0443ff59dbe5fc9a6c2f2f49d0';
const PATCHED_FILE_SHA256: Record<string, string> = {
  'dist/MeltMethodHandler-7IvqU9hi.js':
    '6da58af3b317a9acce3e5fd8d30935297063eb5131c0c7039df05605807bffca',
  'dist/MintSwapErrors-BWp0d7b2.d.ts':
    '2a97545d7ee96a4c00c1778a95e10d55aa31d12408c526050abb2d007aec049e',
  'dist/adapter.d.ts': '23e92f3c9ce1abb75fd17cb28a60901f18be370eef4983288648186438d8f719',
  'dist/adapter.js': '47e9d91a5faf4153e669df8596a27db60924b7467a42e43a61de7eb3ae59e499',
  'dist/index-40_H-rgL.d.ts': 'd74ae7288209535c104cf03cfe1009595e8154d11e9c5bec11abd082e81f2d3a',
  'dist/index.d.ts': '2c8dc96f726e8b1b7640dde128b57790262fdfc723bf3dc035d8fd5e476023f1',
  'dist/index.js': '79766c8a24f07af2d2f9f30b9c37e73e9678e60311f3f10cf6ae9e61070d2a5d',
  'dist/plugin-DCD3Ju3j.d.ts': 'd1ddedb437d6b2ad4a40ac1e4b9f45f09c7ee511fe60f1daceba5282ffc6d7b4',
};

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('@cashu/coco-core carries one patch', () => {
  it('found the installed bundle to check', () => {
    expect(bundlePath).toBeTruthy();
  });

  it('has only the pinned core patch registered against a coco package', () => {
    const root = JSON.parse(
      readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8')
    ) as { patchedDependencies?: Record<string, string> };
    const patched = Object.entries(root.patchedDependencies ?? {}).filter(([name]) =>
      name.startsWith('@cashu/coco-')
    );
    expect(patched).toEqual([
      [`@cashu/coco-core@${COCO_VERSION}`, `app/patches/${COCO_CORE_PATCH}`],
    ]);
  });

  it('has no other coco patch file waiting to be registered', () => {
    const files = readdirSync(PATCHES_DIR).filter(
      (name) => /coco/i.test(name) && /\.patch$/.test(name)
    );
    expect(files).toEqual([COCO_CORE_PATCH]);
  });

  it('changes only the published bundle and its type declarations', () => {
    const patch = readFileSync(resolve(PATCHES_DIR, COCO_CORE_PATCH), 'utf8');
    const files = patch
      .split('\n')
      .filter((line) => line.startsWith('diff --git '))
      .map((line) => line.split(' b/')[1]);
    expect(files.every((file) => /^dist\/[\w.-]+\.(js|d\.ts)$/.test(file ?? ''))).toBe(true);
    expect(files).toContain('dist/index.js');
    // Every file the patch touches is one whose installed bytes are pinned.
    expect([...files].sort()).toEqual(Object.keys(PATCHED_FILE_SHA256).sort());
  });

  it('is the patch that was reviewed, byte for byte', () => {
    expect(sha256(resolve(PATCHES_DIR, COCO_CORE_PATCH))).toBe(PATCH_SHA256);
  });

  it.each(Object.entries(PATCHED_FILE_SHA256))(
    'left %s installed exactly as the patch builds it',
    (file, digest) => {
      // `bundlePath` is `<package>/dist/index.js`.
      const packageRoot = dirname(dirname(bundlePath ?? ''));
      expect(sha256(resolve(packageRoot, file))).toBe(digest);
    }
  );

  it('carries the offline prepare option and refuses what has no exact match', () => {
    expect(bundle).toContain('offline: input.offline');
    expect(bundle).toContain('function selectStoredProofs(amount, available, keyChain)');
    expect(bundle).toContain('Offline send requires stored proofs matching the exact amount');
  });

  it('keeps the online path refreshing stale mint data', () => {
    expect(bundle).toContain(
      'await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl)'
    );
  });

  it('carries none of the reclaim code the earlier patch added', () => {
    expect(bundle).not.toContain('collectSigningKeys');
    expect(bundle).not.toContain('assertReclaimable');
    expect(bundle).not.toContain('no key held that may spend it yet');
  });
});

/**
 * What the app's gate relies on: the core refuses, and leaves the send alone.
 *
 * The refusal has to come before the operation is recorded as rolling back,
 * because nothing writes `pending` back afterwards — a send left in
 * `rolling_back` is one `finalize` skips when the recipient claims it.
 */
describe('@cashu/coco-core and a P2PK send that has left', () => {
  const MINT = 'https://mint.example';
  const OPERATION = 'send-locked';
  const SECRET = JSON.stringify([
    'P2PK',
    { nonce: '00'.repeat(32), data: `02${'ab'.repeat(32)}`, tags: [] },
  ]);

  async function walletWithPendingLockedSend() {
    const { initializeCoco, MemoryRepositories } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the real, installed bundle
      require('@cashu/coco-core') as typeof import('@cashu/coco-core');
    const repo = new MemoryRepositories();
    const manager = await initializeCoco({
      repo,
      seedGetter: async () => new Uint8Array(64).fill(1),
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
      },
    });
    const now = Date.now();
    // Rows as the wallet's own repositories hold them, written directly: the
    // send that produced them would need a mint.
    const lockedProof = {
      id: '00ad268c4d1f5826',
      amount: 8,
      secret: SECRET,
      C: `02${'cd'.repeat(32)}`,
      mintUrl: MINT,
      unit: 'sat',
      state: 'inflight',
      usedByOperationId: OPERATION,
    };
    const pendingSend = {
      id: OPERATION,
      state: 'pending',
      mintUrl: MINT,
      amount: 8,
      unit: 'sat',
      method: 'p2pk',
      methodData: { pubkey: `02${'ab'.repeat(32)}` },
      needsSwap: false,
      fee: 0,
      inputAmount: 8,
      inputProofSecrets: [SECRET],
      createdAt: now,
      updatedAt: now,
    };
    type Proofs = Parameters<typeof repo.proofRepository.saveProofs>[1];
    type Send = Parameters<typeof repo.sendOperationRepository.create>[0];
    await repo.proofRepository.saveProofs(MINT, [lockedProof] as unknown as Proofs);
    await repo.sendOperationRepository.create(pendingSend as unknown as Send);
    return manager;
  }

  it('refuses to reclaim it and leaves it pending', async () => {
    const manager = await walletWithPendingLockedSend();
    try {
      await expect(manager.ops.send.reclaim(OPERATION)).rejects.toThrow(
        'P2PK Send Operation in pending state can not be rolled back.'
      );
      expect((await manager.ops.send.get(OPERATION))?.state).toBe('pending');
    } finally {
      await manager.dispose();
    }
  });
});
