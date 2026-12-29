import { createHash } from "node:crypto";
import type { Core } from "../../core";
import type { SandboxdClient } from "../sandbox";
import { contextById } from "./contexts";
import { resealSession } from "./sessions";

/**
 * ADR-0152: the state of every open signed-in page is saved about once a minute, whatever the bot is doing. Sites renew
 * their session by themselves while a page is open; the seal after each bot call missed everything that happened between
 * calls, and lost it when the browser went idle, its container stopped or the server restarted. What can still be lost is
 * the last minute before a crash.
 *
 * The export is `passive`: it does not count as use, so an idle page still closes. A page is sealed again only when
 * its state changed (a hash of it, in this process's memory), inside its owner's own transaction. One API process does it
 * at a time.
 */
export const KEEP_ALIVE_MS = 60_000;
const PAGE = 200;
const AT_ONCE = 4;
const TIMEOUT_MS = 15_000;
/** Any constant shared by every API process, apart from the browser sweep's. */
const LOCK_KEY = 0x0c3a_0152;

export interface BrowserKeepAlive {
  /** One pass; how many pages were sealed again. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): void;
}

interface Row {
  organization_id: string;
  user_id: string;
  context_id: string;
}

export function createBrowserKeepAlive(core: Core, client: SandboxdClient | null): BrowserKeepAlive {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let hashes = new Map<string, string>();

  async function save(row: Row, seen: Map<string, string>): Promise<boolean> {
    const tenant = { organizationId: row.organization_id, userId: row.user_id };
    const read = () => core.db.withTenant(tenant, (tx) => contextById(tx, row.context_id));
    const page = await read();
    if (!client || !page || page.closedAt !== null || !page.sessionId || page.signInPending) return false;
    const startedAt = Date.now();
    const { storageState } = await client.call(
      "contextExportState",
      {
        target: { orgId: row.organization_id, agentId: page.agentId },
        contextId: page.id,
        passive: true,
      },
      { timeoutMs: TIMEOUT_MS },
    );
    const hash = `${page.sessionId}:${createHash("sha256").update(storageState).digest("hex")}`;
    if (hashes.get(page.id) === hash) {
      seen.set(page.id, hash);
      return false;
    }
    // A sign-in that ended while the page was read moved it to another session: that one has its own state.
    const { sessionId } = page;
    const sealed = await core.db.withTenant(tenant, async (tx) => {
      const now = await contextById(tx, page.id);
      if (!now || now.closedAt !== null || now.sessionId !== sessionId || now.signInPending) return false;
      return resealSession(tx, core, { userId: row.user_id, sessionId, state: storageState, startedAt });
    });
    if (sealed) seen.set(page.id, hash);
    return sealed;
  }

  async function pass(): Promise<number> {
    if (!client) return 0;
    const lock = await core.db.pool.connect();
    const seen = new Map<string, string>();
    let sealed = 0;
    try {
      const got = await lock.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [LOCK_KEY]);
      if (!got.rows[0]?.ok) return 0;
      try {
        for (let after: string | null = null; ; ) {
          const rows: Row[] = (
            await core.db.pool.query<Row>(
              "select organization_id, user_id, context_id from app.browser_signed_in_pages($1, $2)",
              [after, PAGE],
            )
          ).rows;
          for (let i = 0; i < rows.length; i += AT_ONCE)
            await Promise.all(
              rows.slice(i, i + AT_ONCE).map(async (row) => {
                try {
                  if (await save(row, seen)) sealed += 1;
                } catch (err) {
                  core.log.warn(
                    { contextId: row.context_id, error: (err as Error | undefined)?.name },
                    "browser session keep-alive failed",
                  );
                }
              }),
            );
          if (rows.length < PAGE) break;
          after = rows.at(-1)?.context_id ?? null;
        }
        hashes = seen;
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [LOCK_KEY]);
      }
    } finally {
      lock.release();
    }
    return sealed;
  }

  const runOnce = () => {
    running ??= pass().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        runOnce().catch((err: Error) =>
          core.log.warn({ error: err?.name }, "browser session keep-alive pass failed"),
        );
      }, KEEP_ALIVE_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
