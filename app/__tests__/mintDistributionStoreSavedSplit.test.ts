/**
 * @jest-environment node
 *
 * A saved split as an older build left it on the phone, read back through the
 * real profile storage: a share that cannot be read loads as 0, the Balance
 * split screen's initialization repairs the total, and the repair is what is
 * saved and what the next launch reads.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { computeRebalancePlan } from '@/features/mint/components/rebalance/rebalancePlanner';
import { signalMigrationsComplete } from '@/shared/lib/cashu/profileScopedStorage';
import { useProfileStore } from '@/shared/stores/global/profileStore';
import { useMintDistributionStore } from '@/shared/stores/profile/mintDistributionStore';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/shared/lib/logger', () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const named: Record<string, unknown> = { redactError: (e: unknown) => e };
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : log) });
});

const ACCOUNT = 'a'.repeat(64);
const KEY = `mint-distribution-store:profile:${ACCOUNT}`;
const [A, B, C] = ['https://a.mint', 'https://b.mint', 'https://c.mint'];

const split = () => useMintDistributionStore.getState().getDistribution('sat');

/** What is on the phone for the account, once pending writes have landed. */
async function savedRaw() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return AsyncStorage.getItem(KEY);
}

async function saved() {
  const raw = await savedRaw();
  return raw ? JSON.parse(raw).state.distributions : null;
}

/** Start again with nothing in memory and `raw` on the phone, as a launch does. */
async function launchWith(raw: string | null) {
  // Emptying the store saves the empty state: put the phone's copy back after it.
  useMintDistributionStore.setState({ distributions: {} });
  await savedRaw();
  if (raw === null) await AsyncStorage.removeItem(KEY);
  else await AsyncStorage.setItem(KEY, raw);
  await useMintDistributionStore.persist.rehydrate();
}

const relaunch = async () => launchWith(await savedRaw());

beforeEach(async () => {
  await AsyncStorage.clear();
  await useProfileStore.persist.rehydrate();
  useProfileStore.setState({
    activeAccountIndex: 0,
    profiles: [{ accountIndex: 0, pubkey: ACCOUNT, addedAt: 1 }],
  });
  signalMigrationsComplete();
});

async function seed(sat: Record<string, unknown>) {
  const version = useMintDistributionStore.persist.getOptions().version;
  await launchWith(
    JSON.stringify({ state: { distributions: { sat, usd: { [A]: 10_000 } } }, version })
  );
}

it('repairs a saved split with an unreadable share, and saves the repair', async () => {
  // 6,000 bp readable; B's share was written as null, C's out of range.
  await seed({ [A]: 6000, [B]: null, [C]: 10_001 });
  expect(split()).toEqual({ [A]: 6000, [B]: 0, [C]: 0 });

  useMintDistributionStore.getState().initializeDistribution('sat', [A, B, C]);

  expect(split()).toEqual({ [A]: 10_000, [B]: 0, [C]: 0 });
  expect(await saved()).toEqual({ sat: { [A]: 10_000, [B]: 0, [C]: 0 }, usd: { [A]: 10_000 } });

  await relaunch();
  expect(split()).toEqual({ [A]: 10_000, [B]: 0, [C]: 0 });
});

it('keeps the proportions of the shares it could read', async () => {
  await seed({ [A]: 4500, [B]: 1500, [C]: 'half' });

  useMintDistributionStore.getState().initializeDistribution('sat', [A, B, C]);
  await relaunch();

  expect(split()).toEqual({ [A]: 7500, [B]: 2500, [C]: 0 });
});

it('leaves a saved split that adds up exactly as it was saved', async () => {
  await seed({ [A]: 5000, [B]: 3000, [C]: 2000 });
  const before = await savedRaw();

  useMintDistributionStore.getState().initializeDistribution('sat', [A, B, C]);

  expect(await savedRaw()).toBe(before);
  expect(split()).toEqual({ [A]: 5000, [B]: 3000, [C]: 2000 });
});

it('reads a share lost this way as 0%, so a plan moves that mint’s money out', async () => {
  // An unreadable share and a share of 0% are the same value once loaded.
  await seed({ [A]: 6000, [B]: null });
  useMintDistributionStore.getState().initializeDistribution('sat', [A, B]);

  const plan = computeRebalancePlan(
    [
      { mintUrl: A, balance: 0 },
      { mintUrl: B, balance: 1000 },
    ],
    split()
  );

  expect(plan.targetBalances).toEqual({ [A]: 1000, [B]: 0 });
  expect(plan.steps.map((step) => [step.fromMintUrl, step.toMintUrl])).toEqual([[B, A]]);
});

it('gives a mint trusted since the split was saved 0% when Balance split opens, so the plan after it moves that mint’s money out', async () => {
  await seed({ [A]: 5000, [B]: 5000 });

  // Balance split opens with the new mint C among the account's mints, then Next.
  useMintDistributionStore.getState().initializeDistribution('sat', [A, B, C]);
  expect(await saved()).toMatchObject({ sat: { [A]: 5000, [B]: 5000, [C]: 0 } });
  const plan = computeRebalancePlan(
    [
      { mintUrl: A, balance: 1000 },
      { mintUrl: B, balance: 1000 },
      { mintUrl: C, balance: 1000 },
    ],
    split()
  );

  expect(plan.targetBalances).toEqual({ [A]: 1500, [B]: 1500, [C]: 0 });
  expect(plan.steps.every((step) => step.fromMintUrl === C)).toBe(true);
  expect(plan.steps).toHaveLength(2);
});
