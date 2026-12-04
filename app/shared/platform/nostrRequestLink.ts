import type { SQLiteDatabase } from 'expo-sqlite';
import type { NostrRequestLink } from 'wallet/operations';

const table = 'sovran_nostr_request_sends';

/** Each write commits on Expo's separate transaction connection. A concurrent
 * Coco transaction on the root connection cannot later roll it back. */
export function nostrRequestLink(db: SQLiteDatabase, fingerprint: string): NostrRequestLink {
  return {
    async read() {
      let saved: Awaited<ReturnType<NostrRequestLink['read']>> = null;
      await db.withExclusiveTransactionAsync(async (tx) => {
        await tx.execAsync(`CREATE TABLE IF NOT EXISTS ${table} (
          fingerprint TEXT PRIMARY KEY NOT NULL, operationId TEXT NOT NULL,
          singleUse INTEGER NOT NULL CHECK(singleUse IN (0,1)),
          accepted INTEGER NOT NULL DEFAULT 0 CHECK(accepted IN (0,1))
        )`);
        const row = await tx.getFirstAsync<{
          operationId: string;
          singleUse: number;
          accepted: number;
        }>(
          `SELECT operationId, singleUse, accepted FROM ${table} WHERE fingerprint=?`,
          fingerprint
        );
        if (row) {
          if (
            typeof row.operationId !== 'string' ||
            !row.operationId ||
            ![0, 1].includes(row.singleUse) ||
            ![0, 1].includes(row.accepted)
          ) {
            throw new Error('Unreadable Nostr payment request link');
          }
          saved = {
            operationId: row.operationId,
            singleUse: row.singleUse === 1,
            accepted: row.accepted === 1,
          };
        }
      });
      return saved;
    },
    async bind(previousId, operationId, singleUse) {
      let bound = false;
      await db.withExclusiveTransactionAsync(async (tx) => {
        const result =
          previousId === undefined
            ? await tx.runAsync(
                `INSERT INTO ${table} (fingerprint, operationId, singleUse) VALUES (?, ?, ?)
               ON CONFLICT(fingerprint) DO NOTHING`,
                fingerprint,
                operationId,
                Number(singleUse)
              )
            : await tx.runAsync(
                `UPDATE ${table} SET operationId=?, singleUse=?, accepted=0 WHERE fingerprint=? AND operationId=?`,
                operationId,
                Number(singleUse),
                fingerprint,
                previousId
              );
        bound = result.changes === 1;
      });
      return bound;
    },
    async accepted(operationId) {
      await db.withExclusiveTransactionAsync(async (tx) => {
        await tx.runAsync(
          `UPDATE ${table} SET accepted=1 WHERE fingerprint=? AND operationId=?`,
          fingerprint,
          operationId
        );
      });
    },
  };
}
