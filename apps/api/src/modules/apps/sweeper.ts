import type { Apps } from "./context";
import { APP_FILE_PARTS, appFileKey } from "./files";

const EVERY_MS = 30 * 60_000;
const BATCH = 200;
/** Any constant shared by every API process; one of them sweeps at a time. */
const LOCK = 0x0c3a_0173;

/**
 * Takes away what nobody can bring back any more (ADR-0173): files no row has named for a day, and deleted rows and apps
 * after their 30 days. The database says what is due and checks it again before it deletes; bytes go first, so nothing
 * is forgotten in storage.
 */
export function createAppSweeper({ core, storage }: Pick<Apps, "core" | "storage">) {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;

  async function sweep(): Promise<number> {
    const client = await core.db.pool.connect();
    try {
      const { rows: lock } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [
        LOCK,
      ]);
      if (!lock[0]?.ok) return 0;
      try {
        const { rows } = await client.query<{ organization_id: string; app_id: string; id: string }>(
          "select organization_id,app_id,id from app.due_app_files($1)",
          [BATCH],
        );
        const files = rows.map((r) => ({ organizationId: r.organization_id, appId: r.app_id, id: r.id }));
        if (files.length) {
          // Without storage nothing could be removed, so nothing is forgotten either.
          if (!storage) return 0;
          await storage.remove(files.flatMap((f) => APP_FILE_PARTS.map((part) => appFileKey(f, part))));
        }
        await client.query("select app.purge_apps($1::uuid[])", [files.map((f) => f.id)]);
        return files.length;
      } finally {
        await client.query("select pg_advisory_unlock($1)", [LOCK]);
      }
    } finally {
      client.release();
    }
  }

  const runOnce = () => {
    running ??= sweep().finally(() => {
      running = null;
    });
    return running;
  };
  return {
    runOnce,
    start() {
      timer = setInterval(
        () =>
          void runOnce().catch((err: Error) =>
            core.log.warn({ err: { name: err.name } }, "mini app sweep failed"),
          ),
        EVERY_MS,
      );
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
