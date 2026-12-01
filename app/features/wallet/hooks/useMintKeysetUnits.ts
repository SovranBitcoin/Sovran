import { useEffect, useId, useRef, useState } from 'react';
import { useManager, useMints } from '@cashu/coco-react';

import { getMintKeysetUnits } from '@/shared/lib/cashu/managerInternals';
import { deferWhileRecovering, withdrawDeferred } from '@/shared/lib/cashu/recoverySuppression';
import { walletLog } from '@/shared/lib/logger';

/**
 * Whether `mintUrl`'s keyset read has settled, loaded or failed. The map holds
 * a key for every mint a read has answered for (`undefined` when it failed),
 * so an absent key is a read still running.
 */
export function hasSettledKeysetRead(
  unitsByMint: Record<string, string[] | undefined>,
  mintUrl: string
): boolean {
  return Object.hasOwn(unitsByMint, mintUrl);
}

/**
 * Units each trusted mint actually holds keysets for, keyed by mint URL.
 * `undefined` for a mint means "not known yet" — consumers must treat that
 * as unrestricted (trust the NUT-04 advertisement) so a slow DB read never
 * hides a genuinely supported unit. `hasSettledKeysetRead` tells a read that
 * failed from one still running.
 *
 * Why this exists: some mints advertise NUT-04/05 method-units they have no
 * keysets for (chorus lists bolt11/usd with sat-only keysets); offering such
 * a unit ends in coco's "No valid keysets found" at quote creation. Reads
 * coco's local keyset DB (no network) and refreshes when the trusted-mint
 * set changes or coco updates a mint.
 */
export function useMintKeysetUnits(): Record<string, string[] | undefined> {
  const manager = useManager();
  const { trustedMints } = useMints();
  const [unitsByMint, setUnitsByMint] = useState<Record<string, string[] | undefined>>({});
  // One held reload per holder: a shared key would keep only the last holder's.
  const deferKey = `mint-keyset-units:${useId()}`;
  // A reload this holder had deferred when its effect last ended.
  const owedReload = useRef(false);

  useEffect(() => {
    if (!manager) return;
    let cancelled = false;
    // Reads can overlap (a coco refresh while the first read runs); only the
    // newest one may publish, so a slow older read cannot roll its answer back.
    let latestRead = 0;

    const load = async () => {
      latestRead += 1;
      const read = latestRead;
      const entries = await Promise.all(
        trustedMints.map(async (mint) => {
          try {
            return [mint.mintUrl, await getMintKeysetUnits(manager, mint.mintUrl)] as const;
          } catch {
            // Unknown, not empty — a read failure must not report "issues nothing".
            return [mint.mintUrl, undefined] as const;
          }
        })
      );
      if (cancelled || read !== latestRead) return;
      const next = Object.fromEntries(entries);
      setUnitsByMint((prev) => {
        const prevKeys = Object.keys(prev);
        const unchanged =
          prevKeys.length === entries.length &&
          entries.every(([url, units]) => {
            if (!Object.hasOwn(prev, url)) return false;
            const before = prev[url];
            return (
              before === units ||
              (Array.isArray(before) &&
                Array.isArray(units) &&
                before.length === units.length &&
                before.every((u, i) => u === units[i]))
            );
          });
        if (unchanged) return prev;
        walletLog.debug('wallet.unit.keyset_units', {
          mintCount: entries.length,
          summary: entries.map(([, units]) => units?.join('+') ?? '?').join(','),
        });
        return next;
      });
    };

    void load();
    // The effect re-ran mid-recovery: the held reload read the old mint list.
    if (owedReload.current) deferWhileRecovering(deferKey, () => void load());
    owedReload.current = false;
    // Keyset rows change when coco adds/refreshes a mint — re-read then.
    // During recovery these fire per mint while `trustedMints` is still
    // growing, and each reload re-reads (and JSON-parses) every mint's
    // keysets, so hold them for one pass at the end instead.
    const reload = () => {
      if (deferWhileRecovering(deferKey, () => void load())) return;
      void load();
    };
    const offAdded = manager.on('mint:added', reload);
    const offUpdated = manager.on('mint:updated', reload);
    return () => {
      cancelled = true;
      owedReload.current = withdrawDeferred(deferKey);
      offAdded();
      offUpdated();
    };
  }, [manager, trustedMints, deferKey]);

  return unitsByMint;
}
