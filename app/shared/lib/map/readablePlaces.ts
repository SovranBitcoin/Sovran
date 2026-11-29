import type { BtcMapPlace } from '@sovranbitcoin/schemas';

/** Cheap shape check for one saved row: what every reader dereferences. */
function isReadablePlace(row: unknown): row is BtcMapPlace {
  if (typeof row !== 'object' || row === null) return false;
  const { id, lat, lon } = row as { id?: unknown; lat?: unknown; lon?: unknown };
  return typeof id === 'number' && Number.isFinite(lat) && Number.isFinite(lon);
}

const readableByArray = new WeakMap<readonly unknown[], BtcMapPlace[]>();

/**
 * The saved rows a reader can use. The file is checked as an envelope only (a
 * full parse blocks the JS thread for seconds), so a damaged row can be loaded;
 * readers go through this instead of the raw array. A clean array is returned
 * as it is, and the answer is remembered per array.
 */
export function readablePlaces(rows: readonly unknown[] | null | undefined): BtcMapPlace[] {
  if (!rows) return [];
  let readable = readableByArray.get(rows);
  if (!readable) {
    readable = rows.every(isReadablePlace)
      ? (rows as BtcMapPlace[])
      : (rows.filter(isReadablePlace) as BtcMapPlace[]);
    readableByArray.set(rows, readable);
  }
  return readable;
}
