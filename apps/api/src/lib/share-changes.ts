import { randomUUID } from "node:crypto";
import { EventTypes, FileShareChanged, Id } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../core";

/** Trigger changes and stream writes use the same transaction, including across savepoints.
 * Drain before appending so nested file_share.changed events cannot recursively re-enqueue. */
export async function flushShareChanges(tx: Tx, realtime: Pick<Core["realtime"], "appendEvent">) {
  const { rows } = await tx.execute(sql`with pending as materialized (
      select nullif(current_setting('app.share_changes',true),'')::jsonb as recipients
    ), drained as materialized (
      select recipients,set_config('app.share_changes','',true) from pending where recipients is not null
    ) select jsonb_object_keys(recipients) as id from drained order by id`);
  for (const row of rows) {
    const id = Id.parse(row.id);
    await realtime.appendEvent(
      tx,
      `user:${id}`,
      EventTypes.fileShareChanged,
      FileShareChanged.parse({ revision: randomUUID() }),
    );
  }
}
