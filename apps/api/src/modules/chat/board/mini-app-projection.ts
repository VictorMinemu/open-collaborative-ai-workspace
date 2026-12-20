import {
  BOARD_FIELD_TEXT_MAX,
  BoardFieldDefs,
  checkedAppRow,
  miniAppLimits as limits,
  MiniAppCollection,
  type MiniAppRow,
  type MiniAppValues,
  miniAppBytes,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { notFound } from "../../../lib/errors";
import { appHash } from "../../../lib/mini-app-hash";
import { planMiniAppQuery } from "../../../lib/mini-app-predicates";
import { AuthzDeniedError, channelResource } from "../../organization";
import { convTopic, lockNextSeq } from "../service";
import { type BoardGuardCtx, type BoardPrincipal, readableBoard } from "./access";
import { assertAgentOnBoard, columnsOf, readAgentBoard } from "./service";

export const boardUnavailable = () => notFound("Mini app unavailable", "mini_app_unavailable");

/** Board field keys are stable across cards. A binding must be a valid subset of this
 * board's own definitions. No display title, root body, description or attachment is a field. */
export function miniAppBoardBinding(
  board: { templateId: string | null; fields: unknown },
  input: MiniAppCollection,
  defaultColumn: string | null = null,
) {
  const parsed = MiniAppCollection.safeParse(input);
  const definitions = BoardFieldDefs.safeParse(board.fields);
  if (!parsed.success || !definitions.success) throw boardUnavailable();
  const collection = parsed.data;
  const { source, fields, operations } = collection;
  if (source.kind !== "board" || source.templateId !== board.templateId || operations.includes("delete"))
    throw boardUnavailable();
  const approved = fields.map((field) => {
    const def = definitions.data.find((d) => d.key === field.id);
    if (
      !def ||
      def.required !== field.required ||
      (def.type === "select" ? "choice" : def.type) !== field.type ||
      (field.type === "text" && field.maxLength > BOARD_FIELD_TEXT_MAX) ||
      (field.type === "choice" && JSON.stringify(def.options) !== JSON.stringify(field.choices))
    )
      throw boardUnavailable();
    return def;
  });
  if (
    operations.includes("create") &&
    (!defaultColumn ||
      definitions.data.some((d) => d.required && !fields.some((f) => f.id === d.key && f.writable)))
  )
    throw boardUnavailable();
  const fingerprint = appHash("board-binding", { source, approved, defaultColumn });
  return { collection, fingerprint, defaultColumn };
}

export async function lockMiniAppBoards(tx: Tx, ids: readonly string[]) {
  for (const id of Array.from(new Set(ids)).sort()) await lockNextSeq(tx, convTopic(id));
}

export async function projectMiniAppBoard(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  c: MiniAppCollection,
  expected?: string,
) {
  if (c.source.kind !== "board") throw boardUnavailable();
  try {
    const { board, conv, facts } = await readableBoard({ miniAppActor: actor }, tx, ctx, c.source.channelId);
    if (conv.archivedAt) throw boardUnavailable();
    const columns = c.operations.includes("create") ? await columnsOf(tx, conv.id) : [];
    const column = columns.find((c) => c.category === "backlog") ?? columns[0];
    const binding = miniAppBoardBinding(board, c, column?.id ?? null);
    if (expected !== undefined && binding.fingerprint !== expected) throw boardUnavailable();
    let allowed = false;
    if (actor.agentId) {
      if (c.operations.includes("create")) {
        try {
          await assertAgentOnBoard(
            tx,
            ctx.perms,
            conv,
            { kind: "agent", id: actor.agentId, onBehalfOfUserId: actor.userId },
            "channel.post",
          );
          allowed = true;
        } catch (error) {
          if (!(error instanceof AuthzDeniedError)) throw error;
        }
      }
    } else
      allowed = (
        await ctx.perms.decide(
          tx,
          { kind: "user", userId: actor.userId },
          "channel.post",
          channelResource(facts),
        )
      ).allowed;
    const operations = c.operations.filter((op) => {
      if (actor.agentId && ["update", "delete", "export", "subscribe"].includes(op)) return false;
      return allowed || (op !== "create" && op !== "update");
    });
    return { ...binding, collection: { ...binding.collection, operations }, mayPost: allowed };
  } catch {
    throw boardUnavailable();
  }
}

type Entry = { id: string; own: boolean; version: number; body: Record<string, unknown>; total: number };
export function projectBoardRecord(
  c: MiniAppCollection,
  row: Entry,
  fields: string[],
  edit: boolean,
): MiniAppRow {
  const masked = Object.fromEntries(
    c.fields.flatMap((f) =>
      row.body[f.id] === null || row.body[f.id] === undefined ? [] : [[f.id, row.body[f.id]]],
    ),
  );
  const visible = checkedAppRow(c, masked);
  if (!visible) throw boardUnavailable();
  const values: MiniAppValues = {};
  for (const id of fields) {
    if (!c.fields.some((f) => f.id === id)) throw boardUnavailable();
    if (Object.hasOwn(visible, id)) values[id] = visible[id]!;
  }
  const editable = edit && row.own && c.operations.includes("update");
  // Only an editor needs the owner's CAS version. Other versions are derived exclusively from the visible values.
  const version = editable
    ? row.version
    : 1 + Number.parseInt(appHash("board-row", [row.id, values]).slice(0, 12), 16);
  return { id: row.id, version, editable, own: row.own, values, untrusted: true };
}

export async function readMiniAppBoard(
  tx: Tx,
  ctx: BoardGuardCtx,
  actor: BoardPrincipal,
  c: MiniAppCollection,
  expected: string,
  input: {
    query: unknown;
    id?: string;
    anchor?: { id: string; check: (version: number) => void } | null;
    exporting?: boolean;
    editable?: boolean;
  },
) {
  if (c.source.kind !== "board") throw boardUnavailable();
  const { collection, mayPost } = await projectMiniAppBoard(tx, ctx, actor, c, expected);
  // A bot's existing board tool discloses the one root named by its triggering
  // message. Apply that same predicate inside the projection, before all counts.
  let turnRoot: string | undefined;
  if (actor.agentId) {
    if (!actor.turnMessageId || input.exporting) throw boardUnavailable();
    const { conv } = await readableBoard({ miniAppActor: actor }, tx, ctx, c.source.channelId);
    const result = await readAgentBoard(tx, ctx.perms, {
      conv,
      actor: { kind: "agent", id: actor.agentId, onBehalfOfUserId: actor.userId },
      turnMessageId: actor.turnMessageId,
    });
    if (!result.card) throw boardUnavailable();
    turnRoot = result.card.messageId;
  }
  const editable = !actor.agentId && mayPost && input.editable !== false;
  const plan = planMiniAppQuery(
    collection,
    input.query,
    input.id ? "get" : input.exporting ? "export" : "query",
  );
  const { anchor } = input;
  if (!!plan.cursor !== !!anchor) throw boardUnavailable();
  const after = anchor
    ? sql`position >= (select position from permitted where id=${anchor.id}::uuid)`
    : sql`true`;
  const mask = JSON.stringify(collection.fields.map((f) => f.id));
  const org = tenantOf(tx).organizationId;
  // This materialized source is already scoped to the verified board, live roots and
  // reviewed keys. Even a count or a sort cannot depend on an unapproved column.
  const result = await tx.execute<Entry>(sql`
    with visible as materialized (
      select c.message_id as id, c.version,
        (m.author_kind='user' and m.author_id=${actor.userId}::uuid) as own,
        (select coalesce(jsonb_object_agg(p.key,p.value),'{}'::jsonb) from jsonb_each(c.fields) p
          where ${mask}::jsonb ? p.key and p.value<>'null'::jsonb) as body
        from app.board_cards c join app.messages m
          on m.organization_id=c.organization_id and m.id=c.message_id and m.conversation_id=c.conversation_id
        where c.organization_id=${org}::uuid and c.conversation_id=${c.source.channelId}::uuid and m.deleted_at is null
          and ${turnRoot ? sql`c.message_id=${turnRoot}::uuid` : sql`true`}
          and ${input.id ? sql`c.message_id=${input.id}::uuid` : sql`true`}
    ), permitted as materialized (
      select d.*, (count(*) over())::integer as total,row_number() over(order by ${plan.order}) as position
      from visible d where ${plan.where}
    ) select id,version,own,body,total from permitted where ${after}
      order by position limit ${plan.limit + (anchor ? 2 : 1)}
  `);
  const total = result.rows[0]?.total ?? 0;
  if (anchor) {
    const first = result.rows.shift();
    if (!first || first.id !== anchor.id) throw boardUnavailable();
    anchor.check(projectBoardRecord(collection, first, plan.fields, editable).version);
  }
  if (input.id && !result.rows.length) throw boardUnavailable();
  const rows: MiniAppRow[] = [];
  let bytes = 512;
  for (const row of result.rows.slice(0, plan.limit)) {
    const projected = projectBoardRecord(collection, row, plan.fields, editable);
    bytes += miniAppBytes(JSON.stringify(projected)) + 1;
    if (bytes > limits.resultBytes) break;
    rows.push(projected);
  }
  if (result.rows.length && !rows.length) throw boardUnavailable();
  return { rows, more: rows.length < result.rows.length, total: plan.count ? total : undefined };
}
