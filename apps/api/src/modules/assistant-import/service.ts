import { createHash, randomUUID } from "node:crypto";
import {
  ApplyImportRequest,
  type ApplyImportResponse,
  type AssistantImportUpdatedEvent,
  CreateImportRequest,
  type CreateImportResponse,
  detectSensitive,
  EventTypes,
  hasBlockingFinding,
  IMPORT_ITEM_GROUPS,
  IMPORT_LIMITS,
  ImportItem,
  type ImportItemGroup,
  ImportItemId,
  ImportRefusalCode,
  type ImportRoutine,
  ImportSource,
  type ImportView,
} from "@ocw/contracts";
import { agents, assistantImportFiles, assistantImports, type TenantCtx, type Tx } from "@ocw/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import type { ObjectStorage } from "../artifact";
import { announceAgentChat, createAgentChat } from "../chat";
import type { MemoryActor, MemoryService } from "../memory";
import {
  CUT_LINES,
  GROUP_OF_KIND,
  importLayout,
  type LayoutKind,
  layoutGroupOf,
  SOURCE_LABELS,
} from "./layout";
import {
  ASSISTANT_IMPORT_CAPS,
  PARSED_ITEM_KINDS,
  type ParsedExport,
  type ParsedItem,
  parseExport,
} from "./parse";

/**
 * Phase 07.26 (D-14, D-15, D-17, D-18, D-19, D-20, D-52; AGS4-02, AGS4-07): an import from another assistant, from the
 * upload to the files it writes. Every function runs as the import's owner (the only person who ever reads, changes or
 * deletes it: an explicit owner filter in every query, the owner-only RESTRICTIVE policy as the backstop). Another
 * person, an admin included, finds no such import (404 `import_not_found`).
 *
 * 1. `createImport`: the person's own live personal agent, memory writable for them, a declared size within
 *    `importMaxBytes` → a row `uploading` and a presigned PUT to `org/<org>/imports/<user>/<import>/raw` (ids only,
 *    principle 7). The file's name is checked and never stored, logged or keyed.
 * 2. `markUploaded`: the stored object's size must be the declared one → `parsing` and one ids-only parse job.
 * 3. `parseImport` (the job): the raw bytes go only to the bounded child (`parseExport`); the parent replaces secrets,
 *    caps and stores the preview with its hash, deletes the raw object and tells the owner (`assistant_import.updated`).
 * 4. `applyImport`: the reviewed hash, then the chosen items as files the person writes into their private memory with
 *    the agent, on server-built paths (`importLayout`), each flagged as outside content; the import chat with its
 *    summary card, and one ids-only import turn job.
 *
 * Nothing from the archive becomes a path, an instruction or a payload field: audit rows carry ids and counts, realtime
 * and job payloads ids only (D-17, D-19).
 */

export interface ImportCtx {
  core: Core;
  memory: MemoryService;
  storage: ObjectStorage | null;
}

/** The person acting: the request's tenant context with its user. */
export type ImportViewer = TenantCtx & { userId: string };

/** A presigned upload lives this long (the attachments' TTL). */
const PUT_TTL_SECONDS = 300;
const SECRET_MARKER = "[removed: looked like a secret]";
const DAY_MS = 86_400_000;
/** The import turn waits at most this long for a turned-off agent (import-turns.ts). */
export const IMPORT_TURN_WAIT_DAYS = 7;

const iso = (v: string) => new Date(v).toISOString();
const dayOf = (v: string) => iso(v).slice(0, 10);
const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

/** `org/<org>/imports/<user>/<import>/raw`: ids only (principle 7, the schema's `assistant_imports_raw_key_check`). */
export function rawKey(organizationId: string, userId: string, importId: string): string {
  return `org/${organizationId}/imports/${userId}/${importId}/raw`;
}

const importNotFound = () => notFound("Import not found", "import_not_found");
const agentNotFound = () => notFound("Agent not found", "agent_not_found");
const previewStale = () =>
  conflict("This preview changed or is no longer open. Open the import again.", "preview_stale");

// ---------------------------------------------------------------- the stored preview (Zod-checked on every read)

const Kind = z.enum(PARSED_ITEM_KINDS);

const StoredMeta = z.strictObject({
  kind: Kind,
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  routine: z
    .strictObject({
      cron: z.string().max(120).optional(),
      scheduleText: z.string().max(200).optional(),
      instructions: z.string().max(4_000),
    })
    .nullable(),
});

/**
 * What `assistant_imports.preview` holds: the client's view (source and items, no hash: the hash is over this) and the
 * server-only meta per written item (its layout kind, date and routine fields), plus the services the source named
 * (listed as `services` items, never written).
 */
export const StoredPreview = z.strictObject({
  view: z.strictObject({ source: ImportSource, items: z.array(ImportItem).max(IMPORT_LIMITS.items) }),
  meta: z.record(ImportItemId, StoredMeta),
  services: z.array(z.string().min(1).max(120)).max(50),
});
export type StoredPreview = z.infer<typeof StoredPreview>;

/** JSON with every object's keys sorted: the same text whatever order jsonb hands the keys back in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The preview's hash: sha256 hex of its canonical JSON (what `apply` must name). Throws on a malformed preview. */
export function storedPreviewHash(stored: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(StoredPreview.parse(stored)))
    .digest("hex");
}

const storedBytes = (stored: StoredPreview) => utf8(canonicalJson(stored));

/** Every `secret` and `payment_card` span replaced by the marker (right to left, UTF-16 offsets). */
function scrub(text: string): { text: string; replaced: boolean } {
  const spans = detectSensitive(text)
    .spans.filter((s) => s.kind === "secret" || s.kind === "payment_card")
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of spans) out = `${out.slice(0, s.start)}${SECRET_MARKER}${out.slice(s.end)}`;
  return { text: out, replaced: spans.length > 0 };
}

const stillBlocks = (text: string) => hasBlockingFinding(detectSensitive(text).findings);

/** `text` within `max` UTF-8 bytes; a longer one cut on a character boundary and ended with `cutLine`. */
function trimTo(text: string, max: number, cutLine: string): string {
  if (utf8(text) <= max) return text;
  const budget = max - utf8(`\n${cutLine}`);
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const n = utf8(ch);
    if (used + n > budget) break;
    used += n;
    end += ch.length;
  }
  return `${text.slice(0, end)}\n${cutLine}`;
}

/** The layout kind of a parsed item: every kind the reader's answer allows (Claude and IDEM add the others, plan 25). */
function kindOf(kind: ParsedItem["kind"]): LayoutKind {
  switch (kind) {
    case "memory":
      return "memory";
    case "topic":
      return "topic";
    case "instructions":
      return "instructions";
    case "about":
      return "about";
    case "project":
      return "project";
    case "skill":
      return "skill";
    case "routine":
      return "routine";
    case "conversation":
      return "conversation";
  }
}

const groupRank = (g: ImportItemGroup) => IMPORT_ITEM_GROUPS.indexOf(g);

/**
 * The stored preview of parsed items (D-15, D-17; plan 26's paste reuses it): in group order, each item's text and title
 * with every secret and card-number span replaced by `[removed: looked like a secret]` (flag `secret_removed`), an item
 * still blocking left out, conversations cut to 16 KiB and other items to 64 KiB (ending with the fixed cut line), at
 * most 300 items and 4 MiB (the groups at the end, conversations then services, are the first left out). Item ids are
 * minted here; titles stay data (conversations "{date} · {title}").
 */
export function previewOf(
  items: readonly ParsedItem[],
  opts: { source: ImportSource; services?: readonly string[] },
): { stored: StoredPreview; hash: string; bytes: number } {
  const ordered = items
    .map((it, index) => ({ it, index, kind: kindOf(it.kind) }))
    .sort((a, b) => groupRank(GROUP_OF_KIND[a.kind]) - groupRank(GROUP_OF_KIND[b.kind]) || a.index - b.index);
  const stored: StoredPreview = { view: { source: opts.source, items: [] }, meta: {}, services: [] };
  // A margin for the envelope; the exact size is checked at the end.
  const softMax = IMPORT_LIMITS.previewBytes - 4_096;
  let size = 0;
  let n = 0;
  const add = (item: ImportItem, meta: z.infer<typeof StoredMeta> | null): boolean => {
    const cost = utf8(canonicalJson(item)) + (meta ? utf8(canonicalJson(meta)) + item.id.length + 4 : 0) + 1;
    if (stored.view.items.length >= IMPORT_LIMITS.items || size + cost > softMax) return false;
    size += cost;
    stored.view.items.push(item);
    if (meta) stored.meta[item.id] = meta;
    return true;
  };

  for (const { it, kind } of ordered) {
    const title = scrub(it.title);
    const body = scrub(it.text);
    if (stillBlocks(title.text) || stillBlocks(body.text)) continue;
    const conversation = kind === "conversation";
    const text = conversation
      ? trimTo(body.text, IMPORT_LIMITS.conversationBytes, CUT_LINES.conversation)
      : trimTo(body.text, IMPORT_LIMITS.itemBytes, CUT_LINES.item);
    const shown = (conversation && it.date ? `${it.date} · ${title.text}` : title.text).slice(0, 200);
    let routine: z.infer<typeof StoredMeta>["routine"] = null;
    if (kind === "routine" && it.routine) {
      const instructions = scrub(it.routine.instructions).text.slice(0, 4_000);
      const scheduleText =
        it.routine.scheduleText === undefined ? undefined : scrub(it.routine.scheduleText).text.slice(0, 200);
      if (stillBlocks(instructions) || (scheduleText !== undefined && stillBlocks(scheduleText))) continue;
      routine = {
        ...(it.routine.cron === undefined ? {} : { cron: it.routine.cron }),
        ...(scheduleText === undefined ? {} : { scheduleText }),
        instructions,
      };
    }
    n += 1;
    const item: ImportItem = {
      id: `i${n}`,
      group: GROUP_OF_KIND[kind],
      title: shown.trim().length > 0 ? shown : "Untitled",
      bytes: utf8(text),
      flag: title.replaced || body.replaced ? "secret_removed" : null,
      text,
    };
    if (!add(item, { kind, date: it.date, routine })) break;
  }
  for (const raw of opts.services ?? []) {
    if (stored.services.length >= 50) break;
    const name = scrub(raw).text.slice(0, 120).trim();
    if (name.length === 0 || stillBlocks(name)) continue;
    n += 1;
    if (!add({ id: `i${n}`, group: "services", title: name, bytes: 0, flag: null, text: "" }, null)) break;
    stored.services.push(name);
  }
  // The exact size: drop from the end until the canonical JSON fits.
  while (storedBytes(stored) > IMPORT_LIMITS.previewBytes && stored.view.items.length > 0) {
    const last = stored.view.items.pop();
    if (last) {
      delete stored.meta[last.id];
      if (last.group === "services") stored.services = stored.services.filter((s) => s !== last.title);
    }
  }
  const parsed = StoredPreview.parse(stored);
  return { stored: parsed, hash: storedPreviewHash(parsed), bytes: storedBytes(parsed) };
}

// ---------------------------------------------------------------- rows and views

type ImportRow = typeof assistantImports.$inferSelect;

/** The import as its owner sees it, locked for the transaction when `lock`; null for anyone else's. */
async function ownImport(tx: Tx, userId: string, importId: string, lock = false): Promise<ImportRow | null> {
  const q = tx
    .select()
    .from(assistantImports)
    .where(and(eq(assistantImports.id, importId), eq(assistantImports.ownerUserId, userId)))
    .limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/** The person's own live personal agent, or 404 `agent_not_found` (a team bot, someone else's, a deleted one). */
async function ownAgent(tx: Tx, userId: string, agentId: string) {
  const [agent] = await tx
    .select({
      id: agents.id,
      status: agents.status,
      scope: agents.scope,
      ownerUserId: agents.ownerUserId,
      deletedAt: agents.deletedAt,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!agent || agent.deletedAt !== null || agent.scope !== "personal" || agent.ownerUserId !== userId) {
    throw agentNotFound();
  }
  return agent;
}

/** The person's private scope with the agent, which they must be able to write (the memory module decides). */
async function writableScope(ctx: ImportCtx, tx: Tx, userId: string, agentId: string): Promise<string> {
  const scope = await ctx.memory.openScope(tx, userId, { kind: "personal", agentId });
  if (!scope.viewerCan.includes("write")) throw forbidden("Memory is turned off for you.", "memory_off");
  return scope.id;
}

function previewView(row: ImportRow): ImportView["preview"] {
  if (row.status !== "ready" || row.preview === null || row.previewHash === null) return null;
  const stored = StoredPreview.parse(row.preview);
  return {
    source: stored.view.source,
    items: stored.view.items,
    hash: row.previewHash,
    bytes: storedBytes(stored),
  };
}

function toView(row: ImportRow): ImportView {
  const refusal = row.refusalCode === null ? null : ImportRefusalCode.safeParse(row.refusalCode);
  return {
    id: row.id,
    agentId: row.agentId,
    source: row.source,
    status: row.status,
    refusalCode: refusal === null ? null : refusal.success ? refusal.data : "failed",
    preview: previewView(row),
    itemCount: row.itemCount,
    fileCount: row.fileCount,
    chatId: row.conversationId,
    createdAt: iso(row.createdAt),
    parsedAt: row.parsedAt ? iso(row.parsedAt) : null,
    appliedAt: row.appliedAt ? iso(row.appliedAt) : null,
    undoneAt: row.undoneAt ? iso(row.undoneAt) : null,
    expiresAt: iso(row.expiresAt),
  };
}

/** `GET /imports/:id`: the owner's view (never the meta, never a raw key); 404 `import_not_found` for anyone else. */
export async function importView(tx: Tx, viewer: { userId: string }, importId: string): Promise<ImportView> {
  const row = await ownImport(tx, viewer.userId, importId);
  if (!row) throw importNotFound();
  return toView(row);
}

/** `assistant_import.updated { importId, agentId }` on the owner's `user:` stream, ids only (D-20). */
async function announce(core: Core, tx: Tx, row: Pick<ImportRow, "id" | "agentId" | "ownerUserId">) {
  const ev: AssistantImportUpdatedEvent = { importId: row.id, agentId: row.agentId };
  await core.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.assistantImportUpdated, ev);
}

async function removeRaw(ctx: ImportCtx, key: string): Promise<void> {
  if (!ctx.storage) return;
  try {
    await ctx.storage.remove([key]);
  } catch (err) {
    // The 24 h sweep (plan 26) removes what is left; ids and the error's name only.
    ctx.core.log.warn({ err: { name: (err as Error)?.name } }, "assistant import raw object not removed");
  }
}

// ---------------------------------------------------------------- 1. create (D-14, D-15, D-20)

/**
 * `POST /agents/:id/imports` for an archive (`chatgpt`, `claude`, `idem`; the paste branch is plan 26's): the person's
 * own live personal agent and their writable private scope with it, then the declared size within `importMaxBytes`
 * (413 `too_large`, the limit in details, never the name), then the row and, after the commit, a presigned PUT.
 */
export async function createImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  agentId: string,
  body: unknown,
): Promise<CreateImportResponse> {
  const req = CreateImportRequest.parse(body);
  if (req.source === "paste") throw badRequest("Paste the answer on its own page.", "invalid_request");
  const { core } = ctx;
  const importId = randomUUID();
  const key = rawKey(viewer.organizationId, viewer.userId, importId);
  await core.db.withTenant(viewer, async (tx) => {
    await ownAgent(tx, viewer.userId, agentId);
    await writableScope(ctx, tx, viewer.userId, agentId);
    if (!ctx.storage) {
      throw new HttpError(503, "storage_unavailable", "File uploads are not available on this server.");
    }
    const limit = core.env.importMaxBytes;
    if (req.bytes > limit) {
      throw new HttpError(413, "too_large", "This file is larger than this server accepts.", { limit });
    }
    // One upload or parse at a time per person (the partial unique index; plan 26 adds the daily cap).
    const [busy] = await tx
      .select({ id: assistantImports.id })
      .from(assistantImports)
      .where(
        and(
          eq(assistantImports.ownerUserId, viewer.userId),
          sql`${assistantImports.status} in ('uploading', 'parsing')`,
        ),
      )
      .limit(1);
    if (busy) throw conflict("Another import is being read. Wait for it to finish.", "one_at_a_time");
    await tx.insert(assistantImports).values({
      id: importId,
      organizationId: viewer.organizationId,
      agentId,
      ownerUserId: viewer.userId,
      source: req.source,
      status: "uploading",
      rawObjectKey: key,
      rawBytes: req.bytes,
      expiresAt: sql`now() + make_interval(hours => ${IMPORT_LIMITS.rawSweepHours})`,
    });
  });
  const storage = ctx.storage as ObjectStorage;
  const upload = await storage.presignPut(key, "application/octet-stream", req.bytes, PUT_TTL_SECONDS);
  return { importId, upload: { url: upload.url, expiresAt: upload.expiresAt } };
}

// ---------------------------------------------------------------- 2. uploaded (D-15, D-19)

/**
 * `POST /imports/:id/uploaded`: the import must still be `uploading`; the stored object must exist with the declared
 * size (checked outside any transaction), else the import fails and the object is removed (422 `failed`); then
 * `parsing` and one ids-only `assistant_import.parse` job.
 */
export async function markUploaded(
  ctx: ImportCtx,
  viewer: ImportViewer,
  importId: string,
): Promise<ImportView> {
  const { core } = ctx;
  const claim = await core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status !== "uploading" || row.rawObjectKey === null) throw previewStale();
    return { key: row.rawObjectKey, bytes: row.rawBytes };
  });
  let stored: { size: number } | null = null;
  try {
    stored = ctx.storage ? await ctx.storage.head(claim.key) : null;
  } catch {
    stored = null;
  }
  if (stored === null || stored.size !== claim.bytes) {
    await core.db.withTenant(viewer, async (tx) => {
      const row = await ownImport(tx, viewer.userId, importId, true);
      if (row?.status !== "uploading") return;
      await tx
        .update(assistantImports)
        .set({ status: "failed", refusalCode: "failed", rawObjectKey: null, updatedAt: sql`now()` })
        .where(eq(assistantImports.id, row.id));
      await announce(core, tx, row);
    });
    await removeRaw(ctx, claim.key);
    throw new HttpError(422, "failed", "The upload did not arrive complete. Upload the export again.");
  }
  return core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status !== "uploading") throw previewStale();
    const [updated] = await tx
      .update(assistantImports)
      .set({ status: "parsing", updatedAt: sql`now()` })
      .where(eq(assistantImports.id, row.id))
      .returning();
    await core.jobs.sendInTx(
      tx,
      "assistant_import.parse",
      { organizationId: viewer.organizationId, userId: viewer.userId, importId },
      { singletonKey: importId },
    );
    await announce(core, tx, row);
    return toView(updated ?? row);
  });
}

// ---------------------------------------------------------------- 3. parse (the job; D-15, D-17, D-19)

/** The object's bytes, at most `max` (more is null: `too_large`); read outside any transaction. */
async function readRaw(storage: ObjectStorage, key: string, max: number): Promise<Uint8Array | null> {
  const stream = await storage.stream(key);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += b.length;
    if (size > max) {
      stream.destroy();
      return null;
    }
    chunks.push(b);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * The `assistant_import.parse` job body, as the owner: claims a `parsing` import, reads its object outside any
 * transaction (bounded by the declared size and `importMaxBytes`), parses it only in the bounded child, then either
 * stores the preview (`ready`, the detected source, hash, item count, 7 days) or the refusal (`failed` with its code),
 * clears the raw key, audits `assistant_import.parsed` with ids and counts, tells the owner, and after the commit
 * removes the raw object. A job for an import that is no longer `parsing` does nothing.
 */
export async function parseImport(
  ctx: ImportCtx,
  data: { organizationId: string; userId: string; importId: string },
): Promise<void> {
  const { core } = ctx;
  const owner: ImportViewer = { organizationId: data.organizationId, userId: data.userId };
  const claim = await core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, data.userId, data.importId, true);
    if (row?.status !== "parsing" || row.rawObjectKey === null) return null;
    return { key: row.rawObjectKey, bytes: row.rawBytes };
  });
  if (!claim) return;

  let outcome: ParsedExport;
  try {
    const bytes = ctx.storage
      ? await readRaw(ctx.storage, claim.key, Math.min(claim.bytes, core.env.importMaxBytes))
      : null;
    outcome =
      bytes === null
        ? { ok: false, code: ctx.storage ? "too_large" : "failed" }
        : await parseExport(bytes, ASSISTANT_IMPORT_CAPS, { log: core.log });
  } catch {
    outcome = { ok: false, code: "failed" };
  }
  const preview = outcome.ok
    ? previewOf(outcome.items, { source: outcome.source, services: outcome.services })
    : null;
  const written = preview?.stored.view.items.some((i) => i.group !== "services") === true;

  await core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, data.userId, data.importId, true);
    if (row?.status !== "parsing") return;
    if (!outcome.ok || !preview || !written) {
      const code = outcome.ok ? "nothing_found" : outcome.code;
      await tx
        .update(assistantImports)
        .set({ status: "failed", refusalCode: code, rawObjectKey: null, updatedAt: sql`now()` })
        .where(eq(assistantImports.id, row.id));
      await announce(core, tx, row);
      return;
    }
    await tx
      .update(assistantImports)
      .set({
        status: "ready",
        // The detected source wins over the card the person chose (D-14).
        source: preview.stored.view.source,
        preview: preview.stored,
        previewHash: preview.hash,
        itemCount: preview.stored.view.items.length,
        parsedAt: sql`now()`,
        expiresAt: sql`now() + make_interval(days => ${IMPORT_LIMITS.previewDays})`,
        rawObjectKey: null,
        updatedAt: sql`now()`,
      })
      .where(eq(assistantImports.id, row.id));
    // Ids and counts only (D-19): `bytes` is the size of the upload that was read.
    await core.audit.record(tx, {
      action: "assistant_import.parsed",
      resourceType: "assistant_import",
      resourceId: row.id,
      agentId: row.agentId,
      metadata: {
        importId: row.id,
        source: preview.stored.view.source,
        items: preview.stored.view.items.length,
        files: 0,
        bytes: claim.bytes,
      },
    });
    await announce(core, tx, row);
  });
  // D-19: the raw upload is gone once it was read, whatever the outcome.
  await removeRaw(ctx, claim.key);
}

// ---------------------------------------------------------------- 4. apply (D-17, D-18, D-20)

/** The fixed nouns of the summary card's count sentence, in the preview's group order. */
const NOUNS: Readonly<Record<Exclude<ImportItemGroup, "services">, readonly [string, string]>> = {
  memory: ["memory note", "memory notes"],
  instructions: ["instructions file", "instructions files"],
  about: ["about-me file", "about-me files"],
  projects: ["project", "projects"],
  skills: ["skill", "skills"],
  routines: ["routine", "routines"],
  conversations: ["conversation", "conversations"],
};

/** "12 memory notes, 1 instructions file, 22 conversations" (groups in preview order, empty ones left out). */
export function countsSentence(counts: Partial<Record<ImportItemGroup, number>>): string {
  const parts: string[] = [];
  for (const group of IMPORT_ITEM_GROUPS) {
    if (group === "services") continue;
    const n = counts[group] ?? 0;
    if (n > 0) parts.push(`${n} ${NOUNS[group][n === 1 ? 0 : 1]}`);
  }
  return parts.length > 0 ? parts.join(", ") : "Nothing";
}

/** `imported/<source>/<yyyy-mm-dd>/`: the folder an import writes into (the parse day, UTC). */
export const importFolder = (source: string, parsedAt: string) => `imported/${source}/${dayOf(parsedAt)}/`;

/**
 * `POST /imports/:id/apply`: the owner's `ready` import with the hash they reviewed (else 409 `preview_stale`), every
 * chosen id in the preview (else 400). Writes each chosen item (services are listed, never written) as the person,
 * into their private scope with the agent, on `importLayout`'s paths under `imported/<source>/<date>/`, flagged as
 * outside content, and records each file; a full scope's 409 rolls everything back. Then `applied`, the import chat
 * with its summary card when the agent is on, one ids-only `assistant_import.turn` job, the audit (ids and counts)
 * and the owner's event, all in one transaction.
 */
export async function applyImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  importId: string,
  body: unknown,
): Promise<ApplyImportResponse> {
  const req = ApplyImportRequest.parse(body);
  const { core } = ctx;
  return core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status !== "ready" || row.previewHash !== req.previewHash || row.parsedAt === null) {
      throw previewStale();
    }
    const stored = StoredPreview.parse(row.preview);
    const known = new Set(stored.view.items.map((i) => i.id));
    if (req.itemIds.some((id) => !known.has(id))) {
      throw badRequest("Pick items from this preview.", "invalid_request");
    }
    const selected = new Set(req.itemIds);
    const chosen = stored.view.items.filter((i) => selected.has(i.id) && i.group !== "services");
    if (chosen.length === 0) throw badRequest("Pick at least one item to bring over.", "invalid_request");

    const agent = await ownAgent(tx, viewer.userId, row.agentId);
    const scopeId = await writableScope(ctx, tx, viewer.userId, row.agentId);
    const actor: MemoryActor = { kind: "user", userId: viewer.userId };
    const folder = importFolder(row.source, row.parsedAt);
    const taken = (await ctx.memory.listReadableFiles(tx, actor, scopeId, folder)).map((f) =>
      f.path.slice(folder.length),
    );
    const layout = importLayout(
      chosen.map((i) => {
        const meta = stored.meta[i.id];
        if (!meta) throw new Error("import preview item without its meta");
        return { id: i.id, kind: meta.kind, title: i.title, date: meta.date, text: i.text };
      }),
      { source: row.source, date: dayOf(row.parsedAt), taken },
    );

    const counts: Partial<Record<ImportItemGroup, number>> = {};
    let bytes = 0;
    for (const entry of layout) {
      // D-17: written by the person into their own private scope, flagged as outside content; never by the agent.
      const file = await ctx.memory.writeFile(tx, actor, {
        op: "create",
        scopeId,
        path: `${folder}${entry.path}`,
        content: entry.body,
        outsideContent: true,
      });
      if (!file) throw new Error("memory create returned no file");
      await tx.insert(assistantImportFiles).values({
        organizationId: viewer.organizationId,
        importId: row.id,
        ownerUserId: viewer.userId,
        memoryFileId: file.id,
        scopeId,
        path: file.path,
        versionWritten: file.version,
      });
      bytes += file.bytes;
      const group = layoutGroupOf(entry.path);
      if (group) counts[group] = (counts[group] ?? 0) + 1;
    }
    await tx
      .update(assistantImports)
      .set({ status: "applied", appliedAt: sql`now()`, fileCount: layout.length, updatedAt: sql`now()` })
      .where(eq(assistantImports.id, row.id));

    // D-18, D-52: the import's own agent chat and summary card, unless the agent is off (the turn job opens it later).
    const chat =
      agent.status === "disabled"
        ? null
        : await openImportChat(tx, core, { userId: viewer.userId, importId });
    await core.jobs.sendInTx(
      tx,
      "assistant_import.turn",
      { organizationId: viewer.organizationId, userId: viewer.userId, importId },
      { singletonKey: `import-turn:${importId}` },
    );
    await core.audit.record(tx, {
      action: "assistant_import.applied",
      resourceType: "assistant_import",
      resourceId: row.id,
      agentId: row.agentId,
      metadata: { importId: row.id, source: row.source, items: chosen.length, files: layout.length, bytes },
    });
    await announce(core, tx, row);

    const routines: ImportRoutine[] = [];
    for (const i of chosen) {
      const routine = stored.meta[i.id]?.routine;
      if (i.group !== "routines" || !routine || routines.length >= 50) continue;
      routines.push({ name: i.title.slice(0, 120), ...routine });
    }
    return {
      chatId: chat?.conversationId ?? null,
      counts,
      routines,
      services: stored.services.slice(0, 50).map((name) => ({ name })),
    };
  });
}

// ---------------------------------------------------------------- the import chat (D-18, D-43, D-52)

/**
 * The import's agent chat and its summary card, in the owner's transaction: idempotent (the import's stored chat and
 * card, else `createAgentChat` with the open key `import:<id>` and the card's own idempotency key). The chat is
 * "Import from ‹source›", emoji `inbox`, origin `import` with the import as its ref, tainted by construction; the card
 * is platform-owned, posted by the agent for the owner, with the counts, where the files are and an Open in Files
 * action. Null when the import is not the user's or not applied.
 */
export async function openImportChat(
  tx: Tx,
  core: Core,
  p: { userId: string; importId: string },
): Promise<{ conversationId: string; summaryMessageId: string } | null> {
  const row = await ownImport(tx, p.userId, p.importId, true);
  if (row?.status !== "applied" || row.parsedAt === null) return null;
  if (row.conversationId && row.summaryMessageId) {
    return { conversationId: row.conversationId, summaryMessageId: row.summaryMessageId };
  }
  const label = SOURCE_LABELS[row.source];
  const chat = await createAgentChat(
    tx,
    { audit: core.audit, realtime: core.realtime },
    {
      agentId: row.agentId,
      ownerUserId: p.userId,
      title: `Import from ${label}`,
      titleSource: "agent",
      emoji: "inbox",
      originKind: "import",
      originRef: row.id,
      openKey: `import:${row.id}`,
      tainted: true,
    },
  );
  const files = await tx
    .select({ path: assistantImportFiles.path, scopeId: assistantImportFiles.scopeId })
    .from(assistantImportFiles)
    .where(and(eq(assistantImportFiles.importId, row.id), eq(assistantImportFiles.ownerUserId, p.userId)))
    .orderBy(asc(assistantImportFiles.path));
  const folder = importFolder(row.source, row.parsedAt);
  const counts: Partial<Record<ImportItemGroup, number>> = {};
  for (const f of files) {
    const group = f.path.startsWith(folder) ? layoutGroupOf(f.path.slice(folder.length)) : null;
    if (group) counts[group] = (counts[group] ?? 0) + 1;
  }
  const saved = countsSentence(counts);
  const where = folder.slice(0, -1);
  const scopeId = files[0]?.scopeId ?? null;
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: row.agentId,
    conversationId: chat.conversationId,
    threadRootId: null,
    body: `Imported from ${label}`,
    idempotencyKey: `import:${row.id}:summary`,
    onBehalfOfUserId: p.userId,
    cardPlatformOwned: true,
    origin: { kind: "import", refId: row.id, turnEventId: null },
    card: {
      kind: "generic",
      title: `Imported from ${label}`,
      summary: `Saved ${saved} in your private memory.`,
      status: "info",
      statusLabel: "Imported",
      fields: [
        { label: "Saved", value: saved },
        { label: "Where", value: `Your private memory › ${where}` },
      ],
      actions: scopeId
        ? [
            {
              kind: "open",
              label: "Open in Files",
              target: `/agent/${row.agentId}/files/memory/${scopeId}/${folder}`,
            },
          ]
        : [],
    },
  });
  await tx
    .update(assistantImports)
    .set({ conversationId: chat.conversationId, summaryMessageId: posted.messageId, updatedAt: sql`now()` })
    .where(eq(assistantImports.id, row.id));
  await announceAgentChat(tx, { realtime: core.realtime }, chat.conversationId);
  return { conversationId: chat.conversationId, summaryMessageId: posted.messageId };
}

/** Whether the import turn may still wait for a turned-off agent (applied within the last 7 days). */
export const withinTurnWait = (appliedAt: string, now = Date.now()) =>
  now - new Date(appliedAt).getTime() < IMPORT_TURN_WAIT_DAYS * DAY_MS;
