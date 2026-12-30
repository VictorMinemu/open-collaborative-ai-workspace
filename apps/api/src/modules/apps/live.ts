import { type AppChangedEvent, type AppCollection, EphemeralTypes, topic } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { appAuthority } from "../mini-apps";
import type { Apps } from "./context";

/**
 * Who hears that an app changed (ADR-0173). Nothing is said about what changed, or by whom: every client asks again and
 * is answered by its own rights. A collection that not everybody sees is only named to its readers.
 */

/** People told one by one about a private collection or about their access. The rest find out on their next look. */
const TOLD = 200;

type Change = { collections: Set<string>; app: boolean };
/** Changes of one transaction, sent once when it commits. */
const pending = new WeakMap<object, Map<string, { appId: string } & Change>>();

function tell(tx: Tx, ctx: Apps, to: string, appId: string, change: { collection?: string; app?: true }) {
  const { root, afterCommit } = tenantOf(tx);
  const all = pending.get(root) ?? new Map();
  pending.set(root, all);
  const key = `${to} ${appId}`;
  const mine = all.get(key) ?? { appId, collections: new Set(), app: false };
  all.set(key, mine);
  if (change.collection) mine.collections.add(change.collection);
  if (change.app) mine.app = true;
  afterCommit(() => {
    pending.delete(root);
    for (const [at, { appId, collections, app }] of all) {
      const event: AppChangedEvent = { appId, collections: [...collections], app };
      void ctx.core.realtime
        .publishEphemeral(at.split(" ")[0]!, EphemeralTypes.appChanged, event)
        .catch((err: Error) =>
          ctx.core.log.warn({ err: { name: err.name } }, "mini app change not announced"),
        );
    }
    all.clear();
  });
}

export async function peopleOf(tx: Tx, appId: string) {
  const { rows } = await tx.execute<{ user_id: string; role: string }>(
    sql`select user_id,role from app.app_people(${appId}::uuid)`,
  );
  return rows.map((r) => ({ userId: r.user_id, role: r.role }));
}

export async function rowChanged(
  tx: Tx,
  ctx: Apps,
  appId: string,
  { key, sees }: AppCollection,
  authorId: string,
) {
  if (sees === "everyone") return tell(tx, ctx, topic("app", appId), appId, { collection: key });
  const readers = new Set([authorId]);
  if (sees === "author_and_editors")
    for (const p of await peopleOf(tx, appId))
      if (p.role === "owner" || p.role === "edit") readers.add(p.userId);
  for (const id of [...readers].slice(0, TOLD)) tell(tx, ctx, topic("user", id), appId, { collection: key });
}

/** Its page or its name. */
export const appChanged = (tx: Tx, ctx: Apps, appId: string) =>
  tell(tx, ctx, topic("app", appId), appId, { app: true });

/** Who has it. Open pages are asked again whether they may listen, and lists refresh. */
export async function accessChanged(tx: Tx, ctx: Apps, appId: string, before: readonly string[] = []) {
  ctx.core.realtime.invalidateAfterCommit(tx, [topic("app", appId)]);
  appChanged(tx, ctx, appId);
  const now = (await peopleOf(tx, appId)).map((p) => p.userId);
  for (const id of [...new Set([...before, ...now])].slice(0, TOLD))
    tell(tx, ctx, topic("user", id), appId, { app: true });
}

export function registerAppTopic(ctx: Apps) {
  ctx.core.realtime.registerTopicAuthorizer("app", (auth, id) =>
    ctx.core.db.withTenant(auth, async (tx) => {
      if (!(await appAuthority(tx, ctx.perms, { userId: auth.userId })).use) return false;
      const { rows } = await tx.execute<{ ok: boolean }>(
        sql`select exists(select from app.apps where id=${id}::uuid and archived_at is null and app.app_role(id) is not null) as ok`,
      );
      return rows[0]?.ok === true;
    }),
  );
}
