import { hkdfSync } from "node:crypto";
import { WorkHistoryPage, WorkHistoryQuery, WorkTranscriptPage, WorkTranscriptQuery } from "@ocw/contracts";
import { type Tx, tenantOf, workSessions } from "@ocw/db";
import { and, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { decodeKey } from "../../config/env";
import { type App, authOf, type Core, tenant } from "../../core";
import { open, seal } from "../../lib/crypto";
import { badRequest, notFound } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { sessionFactsForSessions } from "./facts";
import { sessionNotFound } from "./hidden";
import type { WorkSessionService } from "./service";
import {
  canonicalHistory,
  type HistoryRecord,
  historyItem,
  historyRevision,
  readHistoryPage,
} from "./transcript";
import type { ShapeSource, ViewerSource } from "./viewer-fields";

const Position = z.strictObject({
  sessionId: z.uuid(),
  lastSeq: z.number().int().positive(),
  seq: z.number().int().positive(),
  revision: z.string().length(64),
});
const EventPosition = Position.extend({
  direction: z.enum(["before", "after"]).optional(),
  boundary: z.number().int().positive().optional(),
});
const SearchPosition = Position.extend({ cutoff: z.string().max(64) });
type Position = z.infer<typeof Position>;

/** Bind each position to one surface and one principal. No query, message or authorization
 * decision travels in the cursor. Only the caller's current grants can open a page. */
function positions(core: Core, req: FastifyRequest, purpose: string) {
  const { userId, organizationId } = authOf(req);
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Invalid history configuration");
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.work-history.v1", 32));
  const scope = JSON.stringify([organizationId, userId, purpose]);
  return {
    write<T extends Position>(value: T) {
      const { ciphertext, iv, tag } = seal(key, JSON.stringify(value), scope);
      return Buffer.concat([iv, tag, ciphertext].map((v) => Buffer.from(v, "base64"))).toString("base64url");
    },
    read<T>(value: string, schema: z.ZodType<T>): T {
      try {
        const bytes = Buffer.from(value, "base64url");
        if (bytes.toString("base64url") !== value) throw new Error();
        const plaintext = open(
          key,
          {
            iv: bytes.subarray(0, 12).toString("base64"),
            tag: bytes.subarray(12, 28).toString("base64"),
            ciphertext: bytes.subarray(28).toString("base64"),
          },
          scope,
        );
        return schema.parse(JSON.parse(plaintext));
      } catch {
        throw badRequest("Invalid history position.");
      }
    },
  };
}

/** filterFor reloads the principal and rules, even on the second pass in the same request. */
async function recheck(tx: Tx, perms: PermissionService, userId: string, sessions: ShapeSource[]) {
  const facts = await sessionFactsForSessions(
    tx,
    sessions.map((s) => s.dto),
    [userId],
  );
  const fresh = sessions.flatMap((s) => {
    const resource = facts.get(s.dto.id)?.get(userId);
    return resource && (!s.folderReserved || s.dto.createdBy === userId) ? [{ ...s, facts: resource }] : [];
  });
  return perms.filterFor(tx, { kind: "user", userId }, fresh, "work_session.read", (s) => s.facts);
}

async function auditAdmin(tx: Tx, core: Core, req: FastifyRequest, readers: ViewerSource[]) {
  for (const { dto, facts } of readers) {
    if ((["viewer", "creator", "device_owner"] as const).some((relation) => facts.relations.has(relation)))
      continue;
    await core.audit.record(tx, {
      action: "work_session.viewed_as_admin",
      resourceType: "work_session",
      resourceId: dto.id,
      sessionId: dto.id,
      deviceId: dto.deviceId,
      clientKind: authOf(req).clientKind,
    });
  }
}

type Match = Position & { snippet: string };

async function matches(tx: Tx, ids: string[], q: string, cutoff: string, limit: number, after?: Position) {
  const result: Match[] = [];
  if (!ids.length) return result;
  let boundary = after && { id: after.sessionId, seq: after.seq };
  // An old invalid envelope consumes no visible slot. Move the internal cursor
  // over the rejected row so a requested page can still include the next match.
  while (result.length <= limit) {
    const take = limit + 1 - result.length;
    const { rows } = await tx.execute<HistoryRecord & { id: string; head: string; snippet: string }>(sql`
      ${canonicalHistory(tx, ids, cutoff)}
      select id, head, seq, type, version, payload, created_at,
        encode(sha256(convert_to(body,'UTF8')), 'hex') as fingerprint,
        substr(body, greatest(1, strpos(lower(body),lower(${q}))-32), 240) as snippet
      from records
      where strpos(lower(body),lower(${q}))>0
        ${boundary ? sql`and (id,seq)<(${boundary.id}::uuid,${boundary.seq}::bigint)` : sql``}
      order by id desc, seq desc limit ${take}`);
    for (const row of rows) {
      // The index identifies candidates. An old private or redacted envelope
      // may contribute a snippet only when its visible row still contains it.
      const visible = historyItem(row.id, row);
      const text =
        visible?.kind === "event" && visible.event.type === "assistant.message"
          ? visible.event.text
          : visible?.kind === "prompt"
            ? visible.body
            : visible?.kind === "title"
              ? visible.text
              : undefined;
      if (!text?.includes(row.snippet)) continue;
      result.push({
        sessionId: row.id,
        lastSeq: Number(row.head),
        seq: Number(row.seq),
        revision: historyRevision(row),
        snippet: row.snippet.slice(0, 240).replace(/[\uD800-\uDBFF]$/, ""),
      });
    }
    const last = rows.at(-1);
    if (!last || rows.length < take) break;
    boundary = { id: last.id, seq: Number(last.seq) };
  }
  return result;
}

/** Walk the tenant's session ID index. Build full resolver facts in small batches
 * and examine only streams the caller can read, stopping at one extra hit. */
async function historyCandidates(
  tx: Tx,
  svc: WorkSessionService,
  perms: PermissionService,
  userId: string,
  q: string,
  cutoff: string,
  limit: number,
  after?: Position,
) {
  const candidates: Match[] = [];
  const readers: ViewerSource[] = [];
  const tenantScope = eq(workSessions.organizationId, tenantOf(tx).organizationId);
  const batch = 50;
  let boundary: string | undefined;
  while (candidates.length <= limit) {
    const keys = await tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          tenantScope,
          boundary
            ? lt(workSessions.id, boundary)
            : after
              ? lte(workSessions.id, after.sessionId)
              : undefined,
        ),
      )
      .orderBy(desc(workSessions.id))
      .limit(batch);
    if (!keys.length) break;
    const rows = await svc.readableSessions(
      tx,
      userId,
      and(
        tenantScope,
        inArray(
          workSessions.id,
          keys.map((key) => key.id),
        ),
      ),
    );
    const allowed = await perms.filterFor(
      tx,
      { kind: "user", userId },
      rows.filter((s) => !s.folderReserved || s.dto.createdBy === userId),
      "work_session.read",
      (s) => s.facts,
    );
    const hits = await matches(
      tx,
      allowed.map((s) => s.dto.id),
      q,
      cutoff,
      limit - candidates.length,
      after,
    );
    const ids = new Set(hits.map((hit) => hit.sessionId));
    readers.push(...allowed.filter((s) => ids.has(s.dto.id)));
    candidates.push(...hits);
    if (keys.length < batch) break;
    boundary = keys.at(-1)!.id;
  }
  return { candidates, readers };
}

export function registerWorkHistory(app: App, core: Core, svc: WorkSessionService, perms: PermissionService) {
  const limitReads = app.rateLimit({
    max: core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `work-history:${req.auth?.userId ?? req.ip}`,
  });
  const options = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser, limitReads] };
  app.get(
    "/work-sessions/history",
    {
      ...options,
      schema: { tags: ["work-session"], querystring: WorkHistoryQuery, response: { 200: WorkHistoryPage } },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId, sessionId } = authOf(req);
      const q = req.query.q.trim();
      const limit = Number(req.query.limit ?? 20);
      const pages = positions(core, req, `search:${q}`);
      const events = positions(core, req, "transcript");
      const after = req.query.cursor ? pages.read(req.query.cursor, SearchPosition) : undefined;
      return core.db.withTenant(tenant(req), async (tx) => {
        const cutoff =
          after?.cutoff ??
          (await tx.execute<{ cutoff: string }>(sql`select statement_timestamp()::text as cutoff`)).rows[0]!
            .cutoff;
        const { candidates, readers: selectedReaders } = await historyCandidates(
          tx,
          svc,
          perms,
          userId,
          q,
          cutoff,
          limit,
          after,
        );
        markDecided(req);
        if (await core.realtime.isSessionRevoked(sessionId)) throw notFound("Work session not found");
        const readers = await recheck(tx, perms, userId, selectedReaders);
        const current = await matches(
          tx,
          readers.map((s) => s.dto.id),
          q,
          cutoff,
          limit,
          after,
        );
        const page = candidates.filter((r) =>
          current.some((v) => v.sessionId === r.sessionId && v.seq === r.seq && v.revision === r.revision),
        );
        const selected = page.slice(0, limit);
        await auditAdmin(
          tx,
          core,
          req,
          readers.filter((s) => selected.some((hit) => hit.sessionId === s.dto.id)),
        );
        const items = selected.map(({ snippet, ...row }) => ({
          sessionId: row.sessionId,
          snippet,
          cursor: events.write(row),
        }));
        const last = selected.at(-1);
        let nextCursor: string | null = null;
        if (last && page.length > limit) {
          const { snippet: _, ...position } = last;
          nextCursor = pages.write({ ...position, cutoff });
        }
        return { items, nextCursor };
      });
    },
  );
  app.get(
    "/work-sessions/:id/transcript",
    {
      ...options,
      schema: {
        tags: ["work-session"],
        params: z.strictObject({ id: z.uuid().refine((id) => id === id.toLowerCase()) }),
        querystring: WorkTranscriptQuery,
        response: { 200: WorkTranscriptPage },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId, sessionId } = authOf(req);
      const { id } = req.params;
      const limit = Number(req.query.limit ?? 30);
      const events = positions(core, req, "transcript");
      return core.db.withTenant(tenant(req), async (tx) => {
        const readable = async () => {
          const source = await svc.sessionSource(tx, id);
          if (!source) return sessionNotFound(tx, id, "Work session not found");
          const [reader] = await recheck(tx, perms, userId, [source]);
          markDecided(req);
          if (!reader) return sessionNotFound(tx, id, "Work session not found");
          return reader;
        };
        await readable();
        const cursor = req.query.before ?? req.query.after;
        const position = cursor ? events.read(cursor, EventPosition) : undefined;
        const head = await core.realtime.lastSeq(tx, `ws:${id}`);
        if (
          position &&
          (position.sessionId !== id ||
            position.lastSeq > head ||
            (position.direction ?? "before") !== (req.query.after ? "after" : "before"))
        )
          throw badRequest("Invalid history position.");
        const lastSeq = position?.lastSeq ?? head;
        const result = await readHistoryPage(tx, id, lastSeq, limit, position);
        if (await core.realtime.isSessionRevoked(sessionId)) throw notFound("Work session not found");
        const reader = await readable();
        const fresh = await readHistoryPage(tx, id, lastSeq, limit, position);
        if (JSON.stringify(result) !== JSON.stringify(fresh)) throw badRequest("Invalid history position.");
        await auditAdmin(tx, core, req, [reader]);
        return {
          ...fresh,
          before: fresh.before ? events.write(fresh.before) : null,
          after: fresh.after ? events.write(fresh.after) : null,
        };
      });
    },
  );
}
