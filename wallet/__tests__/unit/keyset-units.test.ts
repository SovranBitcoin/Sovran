import type { Keyset, Manager } from '@cashu/coco-core';
import { describe, expect, it } from 'vitest';

import { getKeysetUnits } from '../../src/core/keysetUnits';

const MINT = 'https://mint.example.com';
const KEYPAIRS = { 1: '02aa' };

function managerWith(keysets: Partial<Keyset>[]): Manager {
  return {
    mintService: {
      keysetRepo: { getKeysetsByMintUrl: async () => keysets as Keyset[] },
    },
  } as unknown as Manager;
}

// The units Coco's WalletService.buildWallet will build a wallet for: it keeps
// a keyset only when it is not BLS (cashu-ts isBlsKeyset, version byte 02),
// has stored keypairs, and its unit matches after normalizeUnit (trim, lower).
describe('getKeysetUnits', () => {
  it('skips a unit held only under a BLS keyset', async () => {
    const units = await getKeysetUnits(
      managerWith([
        { id: '00aabbccddeeff00', unit: 'sat', keypairs: KEYPAIRS },
        { id: `02${'ab'.repeat(32)}`, unit: 'usd', keypairs: KEYPAIRS },
      ]),
      MINT,
    );
    expect(units).toEqual(['sat']);
  });

  it('normalises a unit the way Coco does', async () => {
    const units = await getKeysetUnits(
      managerWith([
        { id: '00aabbccddeeff00', unit: ' SAT ', keypairs: KEYPAIRS },
        { id: '00aabbccddeeff01', unit: 'EUR', keypairs: KEYPAIRS },
        { id: '00aabbccddeeff02', unit: '', keypairs: KEYPAIRS },
      ]),
      MINT,
    );
    expect(units.sort()).toEqual(['eur', 'sat']);
  });

  it('skips a keyset with no stored keypairs', async () => {
    const units = await getKeysetUnits(
      managerWith([
        { id: '00aabbccddeeff00', unit: 'sat', keypairs: KEYPAIRS },
        { id: '00aabbccddeeff01', unit: 'usd', keypairs: {} },
      ]),
      MINT,
    );
    expect(units).toEqual(['sat']);
  });
});
