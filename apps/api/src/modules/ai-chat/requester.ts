import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";

/**
 * Run a skills or usage operation as the recorded requester or payer in a userless turn transaction.
 * Restore the previous transaction-local identity after the operation, as in memory/access.ts withPersonalOwner.
 * An existing request by that person keeps its own identity.
 */
export async function asRequester<T>(tx: Tx, userId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === userId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}
