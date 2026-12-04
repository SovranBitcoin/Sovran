/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBlindSignature,
  pointFromHex,
  PaymentRequest,
  PaymentRequestTransportType,
} from '@cashu/cashu-ts';
import { ExpoSqliteRepositories } from '@cashu/coco-expo-sqlite';
import { createDefaultOperations } from 'wallet/operations';
import {
  freshSec,
  openSeededCoco,
  seedCoco,
  SEEDED_MINT_URL,
} from '../../wallet/__tests__/integration/helpers/seededCoco';
import { nostrRequestLink } from '@/shared/platform/nostrRequestLink';
import { ExpoSqliteOnNode } from './cocoDatabases/expoSqliteOnNode';

const target = 'nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqq60rzu';
const request = (id?: string, singleUse = false) =>
  new PaymentRequest(
    [{ type: PaymentRequestTransportType.NOSTR, target }],
    id,
    8,
    'sat',
    [SEEDED_MINT_URL],
    undefined,
    singleUse
  ).toEncodedCreqB();

async function openWallet() {
  const folder = mkdtempSync(join(tmpdir(), 'nostr-request-'));
  const path = join(folder, 'wallet.db');
  let db = new ExpoSqliteOnNode(path);
  const repos = () => new ExpoSqliteRepositories({ database: db as never });
  let { manager } = await seedCoco({
    repositories: repos(),
    mintUpdatedAtSec: freshSec(),
    keysets: { sat: { unit: 'sat' } },
    proofs: Array.from({ length: 6 }, () => ({ amount: 4 })),
  });
  const publish = jest.fn(async (_dm: { message: string }) => {});
  const pay = (paymentRequest: string) =>
    createDefaultOperations({
      getManager: () => manager,
      sendNostrDM: publish,
      nostrRequestLink: (_, fingerprint) => nostrRequestLink(db as never, fingerprint),
    }).executePaymentRequest!({ paymentRequest, mintUrl: SEEDED_MINT_URL, amount: 8, unit: 'sat' });

  return {
    pay,
    publish,
    path,
    get manager() {
      return manager;
    },
    get db() {
      return db;
    },
    async reopen() {
      await manager.dispose();
      await db.closeAsync();
      db = new ExpoSqliteOnNode(path);
      manager = await openSeededCoco(repos());
    },
    async close() {
      await manager.dispose();
      await db.closeAsync();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

let spent: boolean;
let wallet: Awaited<ReturnType<typeof openWallet>>;
beforeEach(async () => {
  spent = false;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/swap')) {
      const { outputs } = JSON.parse(String(init?.body)) as {
        outputs: { id: string; B_: string; amount: number }[];
      };
      return Response.json({
        signatures: outputs.map(({ id, B_, amount }) => {
          const key = new Uint8Array(32);
          key[31] = (Math.log2(amount) % 4) + 1;
          return { id, amount, C_: createBlindSignature(pointFromHex(B_), key, id).C_.toHex(true) };
        }),
      });
    }
    if (!String(url).endsWith('/v1/checkstate'))
      throw new Error('Unexpected synthetic mint request');
    const { Ys } = JSON.parse(String(init?.body));
    return Response.json({
      states: Ys.map((Y: string) => ({ Y, state: spent ? 'SPENT' : 'UNSPENT' })),
    });
  });
  wallet = await openWallet();
});
afterEach(async () => {
  await wallet.close();
  jest.restoreAllMocks();
});

it('blocks an unresolved anonymous bill across restarts and case changes, until Coco records collection', async () => {
  const code = request(undefined, true);
  wallet.publish.mockRejectedValueOnce(new Error('relay timeout'));
  await expect(wallet.pay(code.toUpperCase())).rejects.toMatchObject({
    operationId: expect.any(String),
  });
  const [row] = await wallet.db.getAllAsync<Record<string, unknown>>(
    'SELECT * FROM sovran_nostr_request_sends'
  );
  expect(row).toEqual({
    fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    operationId: expect.any(String),
    singleUse: 0,
    accepted: 0,
  });
  expect(JSON.parse(wallet.publish.mock.calls[0][0].message)).toEqual({
    mint: SEEDED_MINT_URL,
    unit: 'sat',
    proofs: expect.any(Array),
  });
  await wallet.reopen();
  await expect(wallet.pay(code.toLowerCase())).rejects.toThrow(/earlier payment/i);
  expect(wallet.publish).toHaveBeenCalledTimes(1);
  spent = true;
  expect((await wallet.manager.ops.send.refresh(String(row.operationId))).state).toBe('finalized');
  await expect(wallet.pay(code)).resolves.toHaveProperty('historyEntry');
  expect(wallet.publish).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  'remembers successful delivery and single-use=%s after a restart',
  async (singleUse) => {
    const code = request('Bill', singleUse);
    await wallet.pay(code);
    await wallet.reopen();
    if (singleUse) await expect(wallet.pay(code)).rejects.toThrow(/already been paid/i);
    else await wallet.pay(code);
    expect(wallet.publish).toHaveBeenCalledTimes(singleUse ? 1 : 2);
  }
);

it('permits another wallet to pay the same bill while the first wallet holds it', async () => {
  const code = request('Bill');
  wallet.publish.mockRejectedValueOnce(new Error('timeout'));
  await expect(wallet.pay(code)).rejects.toThrow();
  const other = await openWallet();
  try {
    await other.pay(code);
    expect(other.publish).toHaveBeenCalledTimes(1);
    await wallet.reopen();
    await expect(wallet.pay(code)).rejects.toThrow(/earlier payment/i);
  } finally {
    await other.close();
  }
});

it('keeps an accepted send held if recording the relay answer fails', async () => {
  const code = request('Bill');
  wallet.publish.mockImplementationOnce(async () => {
    await wallet.db
      .execAsync(`CREATE TRIGGER fail_ack BEFORE UPDATE OF accepted ON sovran_nostr_request_sends
      BEGIN SELECT RAISE(ABORT,'simulated disk fault'); END`);
  });
  await expect(wallet.pay(code)).resolves.toHaveProperty('historyEntry');
  await wallet.reopen();
  await expect(wallet.pay(code)).rejects.toThrow(/earlier payment/i);
  expect(wallet.publish).toHaveBeenCalledTimes(1);
});

it('cancels our reservation without executing when saving the link fails', async () => {
  await nostrRequestLink(wallet.db as never, 'test').read();
  await wallet.db.execAsync(`CREATE TRIGGER fail_bind BEFORE INSERT ON sovran_nostr_request_sends
    BEGIN SELECT RAISE(ABORT,'simulated disk fault'); END`);
  const execute = jest.spyOn(wallet.manager.ops.send, 'execute');
  await expect(wallet.pay(request('Bill'))).rejects.toThrow(/simulated disk fault/);
  expect(execute).not.toHaveBeenCalled();
  expect(wallet.publish).not.toHaveBeenCalled();
  expect(await wallet.manager.ops.send.listPrepared()).toEqual([]);
  await wallet.db.execAsync('DROP TRIGGER fail_bind');
  await wallet.reopen();
  await wallet.pay(request('Bill'));
});

it('keeps a committed link through a crash before execution, and releases it after prepared cancellation', async () => {
  const code = request('Bill', true);
  // Stop at the boundary where a killed process cannot run the execute or its cleanup.
  jest.spyOn(wallet.manager.ops.send, 'execute').mockRejectedValueOnce(new Error('interrupted'));
  jest.spyOn(wallet.manager.ops.send, 'cancel').mockRejectedValueOnce(new Error('interrupted'));
  await expect(wallet.pay(code)).rejects.toThrow();
  expect(wallet.publish).not.toHaveBeenCalled();
  await wallet.reopen();
  await expect(wallet.pay(code)).rejects.toThrow(/earlier payment/i);
  const [prepared] = await wallet.manager.ops.send.listPrepared();
  await wallet.manager.ops.send.cancel(prepared.id);
  await wallet.pay(code);
  expect(wallet.publish).toHaveBeenCalledTimes(1);
});

it('refuses stale replacements and late acknowledgements from competing connections', async () => {
  const other = new ExpoSqliteOnNode(wallet.path);
  try {
    const a = nostrRequestLink(wallet.db as never, 'fingerprint');
    const b = nostrRequestLink(other as never, 'fingerprint');
    expect(await a.read()).toBeNull();
    expect(await b.read()).toBeNull();
    expect(await a.bind(undefined, 'first', false)).toBe(true);
    expect(await b.bind(undefined, 'loser', false)).toBe(false);
    expect(await b.bind('first', 'second', false)).toBe(true);
    expect(await a.bind('first', 'stale', false)).toBe(false);
    await a.accepted('first');
    expect(await b.read()).toEqual({ operationId: 'second', singleUse: false, accepted: false });
  } finally {
    await other.closeAsync();
  }
});

it.each([
  { bill: 'single-use', code: request('Bill', true), fullReclaim: true },
  { bill: 'single-use', code: request('Bill', true), fullReclaim: false },
  { bill: 'reusable without an ID', code: request(), fullReclaim: true },
  { bill: 'reusable without an ID', code: request(), fullReclaim: false },
])(
  'checks the $bill token after reopening SQLite (full reclaim=$fullReclaim)',
  async ({ code, fullReclaim }) => {
    wallet.publish.mockRejectedValueOnce(new Error('timeout'));
    await expect(wallet.pay(code)).rejects.toThrow();
    const [held] = await wallet.manager.ops.send.listInFlight();
    const { proofs } = JSON.parse(wallet.publish.mock.calls[0][0].message) as {
      proofs: { secret: string }[];
    };
    expect(proofs).toHaveLength(2);
    if (!fullReclaim) {
      const repos = new ExpoSqliteRepositories({ database: wallet.db as never });
      await repos.proofRepository.setProofState(SEEDED_MINT_URL, [proofs[0].secret], 'spent');
    }
    await wallet.manager.ops.send.reclaim(held.id);
    await wallet.reopen();
    const recovered = await wallet.manager.ops.send.get(held.id);
    expect(recovered?.state).toBe('rolled_back');
    expect(recovered?.reclaimData?.inputProofSecrets.slice().sort()).toEqual(
      (fullReclaim ? proofs : proofs.slice(1)).map(({ secret }) => secret).sort()
    );

    const prepare = jest.spyOn(wallet.manager.ops.send, 'prepare');
    if (fullReclaim) await expect(wallet.pay(code)).resolves.toHaveProperty('historyEntry');
    else await expect(wallet.pay(code)).rejects.toThrow(/earlier payment/i);
    expect(prepare).toHaveBeenCalledTimes(fullReclaim ? 1 : 0);
    expect(wallet.publish).toHaveBeenCalledTimes(fullReclaim ? 2 : 1);
  }
);

it('refuses a missing linked operation and an unreadable binding before reserving more money', async () => {
  const code = request('Bill');
  wallet.publish.mockRejectedValueOnce(new Error('timeout'));
  await expect(wallet.pay(code)).rejects.toThrow();
  await wallet.db.runAsync("UPDATE sovran_nostr_request_sends SET operationId='missing'");
  const prepare = jest.spyOn(wallet.manager.ops.send, 'prepare');
  await expect(wallet.pay(code)).rejects.toThrow(/earlier payment/i);
  await wallet.db.execAsync(
    'ALTER TABLE sovran_nostr_request_sends RENAME COLUMN accepted TO unreadable'
  );
  await expect(wallet.pay(code)).rejects.toThrow(/accepted/);
  expect(prepare).not.toHaveBeenCalled();
  expect(wallet.publish).toHaveBeenCalledTimes(1);
});

it('cancels a concurrent confirmation that read the bill before another manager paid it', async () => {
  const db = new ExpoSqliteOnNode(wallet.path);
  const other = await openSeededCoco(new ExpoSqliteRepositories({ database: db as never }));
  const code = request('shared multi-use bill');
  let confirmFirst!: () => void;
  const secondHasRead = new Promise<void>((resolve) => {
    confirmFirst = resolve;
  });
  let finishSecond!: () => void;
  const firstFinished = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });
  const operations = createDefaultOperations({
    getManager: () => other,
    sendNostrDM: wallet.publish,
    nostrRequestLink: (_, fingerprint) => {
      const link = nostrRequestLink(db as never, fingerprint);
      return {
        ...link,
        async read() {
          const initial = await link.read();
          confirmFirst();
          await firstFinished;
          return initial;
        },
      };
    },
  });
  try {
    const second = operations.executePaymentRequest!({
      mintUrl: SEEDED_MINT_URL,
      amount: 8,
      unit: 'sat',
      paymentRequest: code,
    });
    await secondHasRead;
    await wallet.pay(code);
    finishSecond();
    await expect(second).rejects.toThrow(/already being paid/i);
    expect(wallet.publish).toHaveBeenCalledTimes(1);
    expect(await other.ops.send.listPrepared()).toEqual([]);
  } finally {
    finishSecond();
    await other.dispose();
    await db.closeAsync();
  }
});

it('keeps an earlier unlinked send in history without assigning it to a later bill', async () => {
  const code = request('historical');
  const old = createDefaultOperations({
    getManager: () => wallet.manager,
    sendNostrDM: wallet.publish,
  });
  wallet.publish.mockRejectedValueOnce(new Error('timeout'));
  await expect(
    old.executePaymentRequest!({
      mintUrl: SEEDED_MINT_URL,
      amount: 8,
      unit: 'sat',
      paymentRequest: code,
    })
  ).rejects.toThrow();
  const [original] = await wallet.manager.ops.send.listInFlight();
  await wallet.reopen();
  await wallet.pay(code);
  const entries = await wallet.manager.ops.send.listInFlight();
  expect(entries).toHaveLength(2);
  expect(entries.some(({ id }) => id === original.id)).toBe(true);
  const row = await wallet.db.getFirstAsync<{ operationId: string }>(
    'SELECT operationId FROM sovran_nostr_request_sends'
  );
  expect(entries.find((entry) => entry.id !== original.id)?.id).toBe(row?.operationId);
});
