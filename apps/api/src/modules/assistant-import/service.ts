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
  type ImportListItem,
  type ImportListResponse,
  ImportRefusalCode,
  type ImportRoutine,
  ImportSource,
  type ImportView,
  type UndoPreview,
} from "@ocw/contracts";
import {
  agents,
  assistantImportFiles,
  assistantImports,
  memoryFiles,
  type TenantCtx,
  type Tx,
  withSavepoint,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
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
import { parsePaste } from "./paste";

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
  view: z.strictObject({
    source: ImportSource,
    items: z.array(ImportItem).max(IMPORT_LIMITS.items),
    leftOut: z.int().min(1).optional(),
  }),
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

/** How much of `text` fits in `max` UTF-8 bytes, on a character boundary (a UTF-16 index). */
function fitting(text: string, max: number): number {
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const n = utf8(ch);
    if (used + n > max) break;
    used += n;
    end += ch.length;
  }
  return end;
}

/** `text` within `max` UTF-8 bytes; a longer one cut on a character boundary and ended with `cutLine`. */
function trimTo(text: string, max: number, cutLine: string): string {
  if (utf8(text) <= max) return text;
  return `${text.slice(0, fitting(text, max - utf8(`\n${cutLine}`)))}\n${cutLine}`;
}

/** Longer than any secret we look for, a private key's block included. */
const CUT_MARGIN_BYTES = 16 * 1024;

/**
 * Scrubbed text of a file the reader cut, without its last bytes: the cut may have left the start of a secret there that
 * nothing recognises any more. Ends after a line when one is near.
 */
function withoutCutEnd(text: string): string {
  const end = fitting(text, Math.max(0, utf8(text) - CUT_MARGIN_BYTES));
  const line = text.lastIndexOf("\n", end);
  return text.slice(0, line > end / 2 ? line : end);
}

/** At most `max` characters, never half of an emoji (`jsonb` refuses a lone surrogate). */
const cutChars = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "");

/**
 * `text` in parts of at most `max` UTF-8 bytes that join back to it exactly. A part ends before a heading, else after a
 * blank line, else after a line, looked for in its second half; else on a character boundary.
 */
function splitText(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (utf8(rest) > max) {
    const end = fitting(rest, max);
    const window = rest.slice(0, end);
    const breaks = [
      window.lastIndexOf("\n#") + 1,
      window.lastIndexOf("\n\n") + 2,
      window.lastIndexOf("\n") + 1,
    ];
    const at = breaks.find((b) => b > end / 2) ?? end;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...parts, rest];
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
 * most 300 items and 4 MiB (the groups at the end, conversations then services, are the first left out). An IDEM file
 * over 64 KiB is split instead, once its secrets are gone ("{title} (1 of 3)"), and goes in whole or not at all. Items
 * left out are counted with the reader's (`leftOut`). Item ids are minted here; titles stay data (conversations
 * "{date} · {title}").
 */
export function previewOf(
  items: readonly ParsedItem[],
  opts: { source: ImportSource; services?: readonly string[]; leftOut?: number | undefined },
): { stored: StoredPreview; hash: string; bytes: number } {
  const ordered = items
    .map((it, index) => ({ it, index, kind: kindOf(it.kind) }))
    .sort((a, b) => groupRank(GROUP_OF_KIND[a.kind]) - groupRank(GROUP_OF_KIND[b.kind]) || a.index - b.index);
  const stored: StoredPreview = { view: { source: opts.source, items: [] }, meta: {}, services: [] };
  // A margin for the envelope; the exact size is checked at the end.
  const softMax = IMPORT_LIMITS.previewBytes - 4_096;
  let size = 0;
  let n = 0;
  let leftOut = opts.leftOut ?? 0;
  type Added = { item: ImportItem; meta: z.infer<typeof StoredMeta> | null };
  /** All of them, or none. */
  const add = (added: readonly Added[]): boolean => {
    const cost = added.reduce(
      (sum, { item, meta }) =>
        sum + utf8(canonicalJson(item)) + (meta ? utf8(canonicalJson(meta)) + item.id.length + 4 : 0) + 1,
      0,
    );
    if (stored.view.items.length + added.length > IMPORT_LIMITS.items || size + cost > softMax) return false;
    size += cost;
    n += added.length;
    for (const { item, meta } of added) {
      stored.view.items.push(item);
      if (meta) stored.meta[item.id] = meta;
    }
    return true;
  };

  for (const { it, kind } of ordered) {
    const title = scrub(it.title);
    const body = scrub(it.text);
    if (it.cut) body.text = withoutCutEnd(body.text);
    const conversation = kind === "conversation";
    const texts = conversation
      ? [trimTo(body.text, IMPORT_LIMITS.conversationBytes, CUT_LINES.conversation)]
      : opts.source === "idem"
        ? splitText(it.cut ? `${body.text}\n${CUT_LINES.file}` : body.text, IMPORT_LIMITS.itemBytes)
        : [trimTo(body.text, IMPORT_LIMITS.itemBytes, CUT_LINES.item)];
    if ([title.text, body.text, ...(texts.length > 1 ? texts : [])].some(stillBlocks)) {
      leftOut += 1;
      continue;
    }
    const shown = cutChars(conversation && it.date ? `${it.date} · ${title.text}` : title.text, 200);
    let routine: z.infer<typeof StoredMeta>["routine"] = null;
    if (kind === "routine" && it.routine) {
      // The file's body, cleaned before it is cut: a secret across the cut would no longer be recognised.
      const instructions = cutChars(body.text, 4_000);
      const scheduleText =
        it.routine.scheduleText === undefined ? undefined : scrub(it.routine.scheduleText).text.slice(0, 200);
      if (stillBlocks(instructions) || (scheduleText !== undefined && stillBlocks(scheduleText))) {
        leftOut += 1;
        continue;
      }
      routine = {
        ...(it.routine.cron === undefined ? {} : { cron: it.routine.cron }),
        ...(scheduleText === undefined ? {} : { scheduleText }),
        instructions,
      };
    }
    const name = shown.trim().length > 0 ? shown : "Untitled";
    const parts = texts.map((text, i): Added => {
      const of = texts.length > 1 ? ` (${i + 1} of ${texts.length})` : "";
      const removed = title.replaced || (of === "" ? body.replaced : text.includes(SECRET_MARKER));
      return {
        item: {
          id: `i${n + i + 1}`,
          group: GROUP_OF_KIND[kind],
          title: `${cutChars(name, 200 - of.length)}${of}`,
          bytes: utf8(text),
          flag: removed ? "secret_removed" : null,
          text,
        },
        meta: { kind, date: it.date, routine: i === 0 ? routine : null },
      };
    });
    if (!add(parts)) leftOut += 1;
  }
  for (const raw of opts.services ?? []) {
    if (stored.services.length >= 50) break;
    const name = scrub(raw).text.slice(0, 120).trim();
    if (name.length === 0 || stillBlocks(name)) continue;
    const item: ImportItem = {
      id: `i${n + 1}`,
      group: "services",
      title: name,
      bytes: 0,
      flag: null,
      text: "",
    };
    if (!add([{ item, meta: null }])) break;
    stored.services.push(name);
  }
  return finishPreview(stored, leftOut);
}

/**
 * The exact size: items dropped from the end (and counted) until the canonical JSON fits 4 MiB; then checked and hashed.
 */
function finishPreview(
  stored: StoredPreview,
  leftOut: number,
): { stored: StoredPreview; hash: string; bytes: number } {
  if (leftOut > 0) stored.view.leftOut = leftOut;
  while (storedBytes(stored) > IMPORT_LIMITS.previewBytes && stored.view.items.length > 0) {
    const last = stored.view.items.pop();
    if (last) {
      delete stored.meta[last.id];
      if (last.group === "services") stored.services = stored.services.filter((s) => s !== last.title);
      else stored.view.leftOut = (stored.view.leftOut ?? 0) + 1;
    }
  }
  const parsed = StoredPreview.parse(stored);
  return { stored: parsed, hash: storedPreviewHash(parsed), bytes: storedBytes(parsed) };
}

const serviceKey = (name: string) => name.normalize("NFC").trim().toLowerCase();

/**
 * Two stored previews as one (07.26-26, D-14: a pasted answer joins the export being read): every written item of
 * `base` then of `extra`, in group order (stable), ids minted again from `i1` with their meta; the services of both,
 * each once (case-insensitive), at most 50; at most 300 items and 4 MiB (the groups at the end go first, and are counted
 * with what each had left out). Both inputs
 * were already scrubbed and cut by `previewOf`, so their texts and flags are kept as they are.
 */
export function mergePreviews(
  base: StoredPreview,
  extra: StoredPreview,
  source: ImportSource,
): { stored: StoredPreview; hash: string; bytes: number } {
  const written = [base, extra].flatMap((p) =>
    p.view.items.flatMap((item) => {
      const meta = p.meta[item.id];
      return item.group === "services" || !meta ? [] : [{ item, meta }];
    }),
  );
  const ordered = written
    .map((w, index) => ({ ...w, index }))
    .sort((a, b) => groupRank(a.item.group) - groupRank(b.item.group) || a.index - b.index);
  const stored: StoredPreview = { view: { source, items: [] }, meta: {}, services: [] };
  let n = 0;
  const leftOut =
    (base.view.leftOut ?? 0) + (extra.view.leftOut ?? 0) + Math.max(0, ordered.length - IMPORT_LIMITS.items);
  for (const { item, meta } of ordered) {
    if (stored.view.items.length >= IMPORT_LIMITS.items) break;
    n += 1;
    const id = `i${n}`;
    stored.view.items.push({ ...item, id });
    stored.meta[id] = meta;
  }
  const seen = new Set<string>();
  for (const name of [...base.services, ...extra.services]) {
    if (stored.services.length >= 50 || stored.view.items.length >= IMPORT_LIMITS.items) break;
    const key = serviceKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    n += 1;
    stored.view.items.push({ id: `i${n}`, group: "services", title: name, bytes: 0, flag: null, text: "" });
    stored.services.push(name);
  }
  return finishPreview(stored, leftOut);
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
    ...(stored.view.leftOut === undefined ? {} : { leftOut: stored.view.leftOut }),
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

// ---------------------------------------------------------------- caps (D-15)

/** An upload whose presigned URL (5 minutes) is long dead: it no longer blocks the next import. */
const STALE_UPLOAD_MINUTES = 15;
const ONE_AT_A_TIME_UQ = "assistant_imports_one_parsing_uq";

const oneAtATime = () => conflict("Another import is being read. Wait for it to finish.", "one_at_a_time");

/** True for the one-upload-or-parse-per-person index's violation, direct or wrapped by Drizzle. */
function oneAtATimeViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (
    (e?.code ?? e?.cause?.code) === "23505" && (e?.constraint ?? e?.cause?.constraint) === ONE_AT_A_TIME_UQ
  );
}

/**
 * The per-person caps (D-15), under the person's import lock (`import:<userId>`), before a new import's row: the
 * person's uploads older than 15 minutes become `expired` first (their URL is dead; the raw keys it answers are removed
 * after the commit), then five imports started in the last 24 h are the most (429 `daily_limit`), then one upload or
 * read at a time (409 `one_at_a_time`; the partial unique index is the backstop, mapped by `insertImport`).
 */
export async function assertImportCaps(core: Core, tx: Tx, viewer: ImportViewer): Promise<string[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`import:${viewer.userId}`}))`);
  const stale = await tx
    .update(assistantImports)
    .set({ status: "expired", rawObjectKey: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(assistantImports.ownerUserId, viewer.userId),
        eq(assistantImports.status, "uploading"),
        sql`${assistantImports.createdAt} < now() - make_interval(mins => ${STALE_UPLOAD_MINUTES})`,
      ),
    )
    .returning({
      id: assistantImports.id,
      agentId: assistantImports.agentId,
      ownerUserId: assistantImports.ownerUserId,
    });
  for (const row of stale) await announce(core, tx, row);

  const [today] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(assistantImports)
    .where(
      and(
        eq(assistantImports.ownerUserId, viewer.userId),
        sql`${assistantImports.createdAt} > now() - interval '24 hours'`,
      ),
    );
  if ((today?.n ?? 0) >= IMPORT_LIMITS.perDay) {
    throw new HttpError(429, "daily_limit", "You can start 5 imports a day. Try again tomorrow.");
  }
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
  if (busy) throw oneAtATime();
  return stale.map((r) => rawKey(viewer.organizationId, viewer.userId, r.id));
}

/** The new import's row; the one-at-a-time index's violation (a race past the lock) is 409 `one_at_a_time`. */
async function insertImport(tx: Tx, insert: (sp: Tx) => Promise<unknown>): Promise<void> {
  try {
    // A savepoint: the violation is answered as a refusal, never as a failed transaction's 500.
    await tx.transaction(async (sp) => {
      await insert(sp as unknown as Tx);
    });
  } catch (err) {
    if (oneAtATimeViolation(err)) throw oneAtATime();
    throw err;
  }
}

// ---------------------------------------------------------------- 1. create (D-14, D-15, D-20)

/**
 * A pasted body as the route reads it: any text up to 1 MiB (the request's body limit), so an answer over 256 KiB is
 * answered 422 `paste_too_long` by `parsePaste`, the way the page explains it (UI-SPEC § 4.7), not a schema 400.
 */
export const LoosePasteText = z.string().max(1_048_576);
const LoosePasteBody = z.strictObject({ source: z.literal("paste"), text: LoosePasteText });

/**
 * `POST /agents/:id/imports`: an archive (`chatgpt`, `claude`, `idem`) or a pasted answer (`createPasteImport`). For an
 * archive: the person's own live personal agent and their writable private scope with it, then the declared size
 * within `importMaxBytes` (413 `too_large`, the limit in details, never the name), the caps, then the row and, after
 * the commit, a presigned PUT.
 */
export async function createImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  agentId: string,
  body: unknown,
): Promise<CreateImportResponse> {
  const paste = LoosePasteBody.safeParse(body);
  if (paste.success) return createPasteImport(ctx, viewer, agentId, paste.data.text);
  const req = CreateImportRequest.parse(body);
  if (req.source === "paste") return createPasteImport(ctx, viewer, agentId, req.text);
  const { core } = ctx;
  const importId = randomUUID();
  const key = rawKey(viewer.organizationId, viewer.userId, importId);
  const stale = await core.db.withTenant(viewer, async (tx) => {
    await ownAgent(tx, viewer.userId, agentId);
    await writableScope(ctx, tx, viewer.userId, agentId);
    if (!ctx.storage) {
      throw new HttpError(503, "storage_unavailable", "File uploads are not available on this server.");
    }
    const limit = core.env.importMaxBytes;
    if (req.bytes > limit) {
      throw new HttpError(413, "too_large", "This file is larger than this server accepts.", { limit });
    }
    const keys = await assertImportCaps(core, tx, viewer);
    await insertImport(tx, (sp) =>
      sp.insert(assistantImports).values({
        id: importId,
        organizationId: viewer.organizationId,
        agentId,
        ownerUserId: viewer.userId,
        source: req.source,
        status: "uploading",
        rawObjectKey: key,
        rawBytes: req.bytes,
        expiresAt: sql`now() + make_interval(hours => ${IMPORT_LIMITS.rawSweepHours})`,
      }),
    );
    return keys;
  });
  for (const k of stale) await removeRaw(ctx, k);
  const storage = ctx.storage as ObjectStorage;
  const upload = await storage.presignPut(key, "application/octet-stream", req.bytes, PUT_TTL_SECONDS);
  return { importId, upload: { url: upload.url, expiresAt: upload.expiresAt } };
}

/** A paste refusal as the page explains it (UI-SPEC § 4.7): 422 with its code, nothing kept. */
function pasteRefused(code: "paste_too_long" | "nothing_found"): HttpError {
  return code === "paste_too_long"
    ? new HttpError(422, "paste_too_long", "This answer is longer than 256 KB. Paste a shorter one.")
    : new HttpError(422, "nothing_found", "We couldn't find the export's sections in this answer.");
}

/**
 * A pasted answer (D-14, D-16): the agent and memory checks of `createImport`, then `parsePaste` in this process (no
 * archive, nothing to inflate; a refusal is 422 with its code and leaves no row), the caps, and the row `ready` at once
 * with its preview and hash (kept 7 days). Nothing is stored in object storage. Audited `assistant_import.parsed`
 * with ids and counts (`bytes` = the paste's UTF-8 size); the owner's `user:` stream hears it.
 */
export async function createPasteImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  agentId: string,
  text: string,
): Promise<CreateImportResponse> {
  const { core } = ctx;
  const parsed = parsePaste(text);
  const importId = randomUUID();
  const stale = await core.db.withTenant(viewer, async (tx) => {
    await ownAgent(tx, viewer.userId, agentId);
    await writableScope(ctx, tx, viewer.userId, agentId);
    if (!parsed.ok) throw pasteRefused(parsed.code);
    const preview = previewOf(parsed.items, { source: "paste", services: parsed.services });
    if (!preview.stored.view.items.some((i) => i.group !== "services")) throw pasteRefused("nothing_found");
    const keys = await assertImportCaps(core, tx, viewer);
    const bytes = utf8(text);
    await insertImport(tx, (sp) =>
      sp.insert(assistantImports).values({
        id: importId,
        organizationId: viewer.organizationId,
        agentId,
        ownerUserId: viewer.userId,
        source: "paste",
        status: "ready",
        rawBytes: bytes,
        preview: preview.stored,
        previewHash: preview.hash,
        itemCount: preview.stored.view.items.length,
        parsedAt: sql`now()`,
        expiresAt: sql`now() + make_interval(days => ${IMPORT_LIMITS.previewDays})`,
      }),
    );
    await core.audit.record(tx, {
      action: "assistant_import.parsed",
      resourceType: "assistant_import",
      resourceId: importId,
      agentId,
      metadata: {
        importId,
        source: "paste",
        items: preview.stored.view.items.length,
        files: 0,
        bytes,
      },
    });
    await announce(core, tx, { id: importId, agentId, ownerUserId: viewer.userId });
    return keys;
  });
  for (const k of stale) await removeRaw(ctx, k);
  return { importId, upload: null };
}

/**
 * `POST /imports/:id/paste` (D-14, UI-SPEC § 4.3): the pasted answer joins the owner's ChatGPT or Claude import as one
 * preview. While it uploads or is read, the paste's own preview waits in the row (`parseImport` merges it after the
 * archive's items); once `ready`, the preview and its hash are rebuilt at once (an apply with the old hash is then 409
 * `preview_stale`). Any other source or status is 409 `preview_stale`; a refused paste is 422 and changes nothing.
 */
export async function attachPaste(
  ctx: ImportCtx,
  viewer: ImportViewer,
  importId: string,
  text: string,
): Promise<ImportView> {
  const { core } = ctx;
  return core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (
      (row.source !== "chatgpt" && row.source !== "claude") ||
      (row.status !== "uploading" && row.status !== "parsing" && row.status !== "ready")
    ) {
      throw previewStale();
    }
    const parsed = parsePaste(text);
    if (!parsed.ok) throw pasteRefused(parsed.code);
    const pasted = previewOf(parsed.items, { source: "paste", services: parsed.services });
    const current = row.preview === null ? null : StoredPreview.parse(row.preview);
    const next =
      current === null
        ? pasted
        : mergePreviews(current, pasted.stored, row.status === "ready" ? current.view.source : "paste");
    const ready = row.status === "ready";
    const [updated] = await tx
      .update(assistantImports)
      .set({
        preview: next.stored,
        // The hash is the one apply must name: only a ready preview has one.
        previewHash: ready ? next.hash : null,
        itemCount: ready ? next.stored.view.items.length : row.itemCount,
        updatedAt: sql`now()`,
      })
      .where(eq(assistantImports.id, row.id))
      .returning();
    await announce(core, tx, row);
    return toView(updated ?? row);
  });
}

// ---------------------------------------------------------------- discard and the list (D-19, D-20; R9)

/**
 * `POST /imports/:id/discard`: a `ready` preview is dropped (`expired`, preview and hash gone); an upload or a read is
 * cancelled (`failed` with no refusal code, the raw key cleared and the object removed after the commit; a parse job
 * that still runs then finds it no longer `parsing`). Anything else is 409 `preview_stale`.
 */
export async function discardImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  importId: string,
): Promise<ImportView> {
  const { core } = ctx;
  const out = await core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    let set: Partial<typeof assistantImports.$inferInsert>;
    if (row.status === "ready") {
      set = { status: "expired", preview: null, previewHash: null };
    } else if (row.status === "uploading" || row.status === "parsing") {
      set = { status: "failed", refusalCode: null, rawObjectKey: null, preview: null, previewHash: null };
    } else {
      throw previewStale();
    }
    const [updated] = await tx
      .update(assistantImports)
      .set({ ...set, updatedAt: sql`now()` })
      .where(eq(assistantImports.id, row.id))
      .returning();
    await announce(core, tx, row);
    return { view: toView(updated ?? row), key: row.rawObjectKey };
  });
  if (out.key) await removeRaw(ctx, out.key);
  return out.view;
}

const LIST_LIMIT = 20;

function toListItem(row: ImportRow): ImportListItem {
  const refusal = row.refusalCode === null ? null : ImportRefusalCode.safeParse(row.refusalCode);
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    refusalCode: refusal === null ? null : refusal.success ? refusal.data : "failed",
    itemCount: row.itemCount,
    fileCount: row.fileCount,
    chatId: row.conversationId,
    createdAt: iso(row.createdAt),
    appliedAt: row.appliedAt ? iso(row.appliedAt) : null,
    undoneAt: row.undoneAt ? iso(row.undoneAt) : null,
  };
}

/**
 * `GET /agents/:id/imports` (UI-SPEC § 4.5): the person's own last 20 imports for their own agent (404
 * `agent_not_found` otherwise), newest first, with the server's upload limit (`importMaxBytes`; null when object
 * storage is not configured, so only a paste works).
 */
export async function listImports(
  ctx: ImportCtx,
  tx: Tx,
  viewer: { userId: string },
  agentId: string,
): Promise<ImportListResponse> {
  await ownAgent(tx, viewer.userId, agentId);
  const rows = await tx
    .select()
    .from(assistantImports)
    .where(and(eq(assistantImports.ownerUserId, viewer.userId), eq(assistantImports.agentId, agentId)))
    .orderBy(desc(assistantImports.createdAt), desc(assistantImports.id))
    .limit(LIST_LIMIT);
  return {
    imports: rows.map(toListItem),
    maxUploadBytes: ctx.storage ? ctx.core.env.importMaxBytes : null,
  };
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
  const archive = outcome.ok
    ? previewOf(outcome.items, {
        source: outcome.source,
        services: outcome.services,
        leftOut: outcome.leftOut,
      })
    : null;

  await core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, data.userId, data.importId, true);
    if (row?.status !== "parsing") return;
    // 07.26-26 (D-14): a pasted answer attached while the archive was read joins it, after the archive's items.
    const pasted = row.preview === null ? null : StoredPreview.safeParse(row.preview);
    const preview =
      archive && pasted?.success
        ? mergePreviews(archive.stored, pasted.data, archive.stored.view.source)
        : archive;
    const written = preview?.stored.view.items.some((i) => i.group !== "services") === true;
    if (!outcome.ok || !preview || !written) {
      const code = outcome.ok ? "nothing_found" : outcome.code;
      await tx
        .update(assistantImports)
        .set({
          status: "failed",
          refusalCode: code,
          rawObjectKey: null,
          preview: null,
          previewHash: null,
          updatedAt: sql`now()`,
        })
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

// ---------------------------------------------------------------- undo (D-19)

const importExpired = () => conflict("This import can't be undone anymore.", "import_expired");

/** A file the import wrote, with the live file it names now (null: deleted since, by the person or a forget). */
interface WrittenFile {
  memoryFileId: string;
  versionWritten: number;
  live: { path: string; version: number; bytes: number } | null;
}

/**
 * The owner's applied import that may still be undone: `applied`, within 30 days of its apply and with its file list
 * (else 409 `import_expired`), with each written file and the live file it names now (read in the owner's transaction:
 * her own private scope, RLS decides).
 */
async function undoable(tx: Tx, userId: string, importId: string, lock: boolean) {
  const row = await ownImport(tx, userId, importId, lock);
  if (!row) throw importNotFound();
  const until = row.appliedAt ? new Date(row.appliedAt).getTime() + IMPORT_LIMITS.undoDays * DAY_MS : 0;
  if (row.status !== "applied" || until <= Date.now()) throw importExpired();
  const rows = await tx
    .select({
      memoryFileId: assistantImportFiles.memoryFileId,
      versionWritten: assistantImportFiles.versionWritten,
    })
    .from(assistantImportFiles)
    .where(and(eq(assistantImportFiles.importId, row.id), eq(assistantImportFiles.ownerUserId, userId)))
    .orderBy(asc(assistantImportFiles.path));
  if (rows.length === 0) throw importExpired();
  const live = await tx
    .select({
      id: memoryFiles.id,
      path: memoryFiles.path,
      version: memoryFiles.version,
      bytes: memoryFiles.bytes,
    })
    .from(memoryFiles)
    .where(
      and(
        inArray(
          memoryFiles.id,
          rows.map((r) => r.memoryFileId),
        ),
        sql`${memoryFiles.deletedAt} is null`,
      ),
    );
  const byId = new Map(live.map((f) => [f.id, f]));
  const files: WrittenFile[] = rows.map((r) => ({ ...r, live: byId.get(r.memoryFileId) ?? null }));
  return { row, files };
}

/**
 * `GET /imports/:id/undo-preview` (D-19, UI-SPEC § 4.13): how many written files Undo deletes (their version is still
 * the one the import wrote) and the ones the person changed since, which stay (their current scope-relative path).
 * Files already deleted are in neither list. 409 `import_expired` after 30 days, once undone or swept.
 */
export async function undoPreview(
  tx: Tx,
  viewer: { userId: string },
  importId: string,
): Promise<UndoPreview> {
  const { files } = await undoable(tx, viewer.userId, importId, false);
  let deletable = 0;
  const kept: UndoPreview["kept"] = [];
  for (const f of files) {
    if (!f.live) continue;
    if (f.live.version === f.versionWritten) deletable += 1;
    else kept.push({ path: f.live.path });
  }
  return { deletable, kept };
}

const errorCode = (err: unknown) => (err instanceof HttpError ? err.code : null);

/**
 * `POST /imports/:id/undo` (D-19): under the import's row lock, each written file whose version is unchanged is deleted
 * by the person through the memory module (`expectedVersion` = the version written: a change that raced in is a 409
 * `memory_version_conflict`, and that file is kept), each in its own savepoint so the undo goes on. Then `undone`, the
 * file list dropped, `assistant_import.undone { importId, source, items, files, bytes }` audited (ids and counts:
 * `items` the files the import wrote, `files` and `bytes` the ones deleted) and the owner told. The import chat, its
 * summary card and the profile stay as they are. Answers the deleted count (`deletable`) and the kept paths.
 */
export async function undoImport(
  ctx: ImportCtx,
  viewer: ImportViewer,
  importId: string,
): Promise<UndoPreview> {
  const { core } = ctx;
  return core.db.withTenant(viewer, async (tx) => {
    const { row, files } = await undoable(tx, viewer.userId, importId, true);
    const actor: MemoryActor = { kind: "user", userId: viewer.userId };
    let deleted = 0;
    let bytes = 0;
    const kept: UndoPreview["kept"] = [];
    for (const f of files) {
      if (!f.live) continue;
      if (f.live.version !== f.versionWritten) {
        kept.push({ path: f.live.path });
        continue;
      }
      try {
        await withSavepoint(
          tx,
          (sp) =>
            ctx.memory.writeFile(sp, actor, {
              op: "delete",
              fileId: f.memoryFileId,
              expectedVersion: f.versionWritten,
            }),
          () => true,
        );
        deleted += 1;
        bytes += f.live.bytes;
      } catch (err) {
        const code = errorCode(err);
        if (code === "memory_version_conflict") kept.push({ path: f.live.path });
        else if (code !== "memory_not_found") throw err;
      }
    }
    await tx
      .update(assistantImports)
      .set({ status: "undone", undoneAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(assistantImports.id, row.id));
    // The list served the undo; nothing keeps it longer (D-19).
    await tx
      .delete(assistantImportFiles)
      .where(
        and(eq(assistantImportFiles.importId, row.id), eq(assistantImportFiles.ownerUserId, viewer.userId)),
      );
    await core.audit.record(tx, {
      action: "assistant_import.undone",
      resourceType: "assistant_import",
      resourceId: row.id,
      agentId: row.agentId,
      metadata: { importId: row.id, source: row.source, items: files.length, files: deleted, bytes },
    });
    await announce(core, tx, row);
    return { deletable: deleted, kept };
  });
}

// ---------------------------------------------------------------- the retention sweep (D-19)

export interface ImportSweepResult {
  due: number;
  /** Raw uploads removed (their import `expired` or `failed` with `timeout` when it was still waiting). */
  raw: number;
  /** Previews purged (`expired`). */
  previews: number;
  /** Applied imports whose file list was dropped. */
  fileLists: number;
  failed: number;
}

type DueSweep = { id: string; organization_id: string; owner_user_id: string; kind: string };

/**
 * One due row, in its owner's tenant transaction (the owner-only policy hides it from anyone else), locked and checked
 * again with the function's own rule before anything changes (another replica or a person may have moved it). Answers
 * what it did and the raw key to remove after the commit.
 */
async function sweepOne(
  ctx: ImportCtx,
  due: DueSweep,
  now: Date,
): Promise<{ did: "raw" | "preview" | "files" | null; key: string | null }> {
  const { core } = ctx;
  const owner: ImportViewer = { organizationId: due.organization_id, userId: due.owner_user_id };
  const at = now.getTime();
  return core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, due.owner_user_id, due.id, true);
    if (!row) return { did: null, key: null };
    const age = (v: string | null) => (v ? at - new Date(v).getTime() : 0);
    if (due.kind === "raw") {
      if (row.rawObjectKey === null || age(row.createdAt) <= IMPORT_LIMITS.rawSweepHours * 3_600_000) {
        return { did: null, key: null };
      }
      const status =
        row.status === "uploading"
          ? { status: "expired" as const }
          : row.status === "parsing"
            ? { status: "failed" as const, refusalCode: "timeout" }
            : {};
      await tx
        .update(assistantImports)
        .set({ ...status, rawObjectKey: null, updatedAt: sql`now()` })
        .where(eq(assistantImports.id, row.id));
      if ("status" in status) await announce(core, tx, row);
      return { did: "raw", key: row.rawObjectKey };
    }
    if (due.kind === "preview") {
      if (
        row.status !== "ready" ||
        age(row.parsedAt ?? row.createdAt) <= IMPORT_LIMITS.previewDays * DAY_MS
      ) {
        return { did: null, key: null };
      }
      await tx
        .update(assistantImports)
        .set({ status: "expired", preview: null, previewHash: null, updatedAt: sql`now()` })
        .where(eq(assistantImports.id, row.id));
      await announce(core, tx, row);
      return { did: "preview", key: null };
    }
    if (due.kind === "files") {
      if (row.status !== "applied" || age(row.appliedAt) <= IMPORT_LIMITS.undoDays * DAY_MS) {
        return { did: null, key: null };
      }
      await tx
        .delete(assistantImportFiles)
        .where(
          and(
            eq(assistantImportFiles.importId, row.id),
            eq(assistantImportFiles.ownerUserId, due.owner_user_id),
          ),
        );
      return { did: "files", key: null };
    }
    return { did: null, key: null };
  });
}

/**
 * The hourly `assistant_import.sweep` (D-19): what `app.due_assistant_import_sweeps` lists across organizations (ids
 * only, at most 500 a run), each row then acted on in its owner's own tenant transaction: a raw upload older than
 * 24 h is removed (an upload still waiting becomes `expired`, a read still waiting `failed` with `timeout`), a preview
 * older than 7 days is purged (`expired`), an applied import's file list older than 30 days is dropped (the import row
 * stays; Undo then answers `import_expired`). A failing row is logged by id and error name and the run goes on; the
 * run logs counts only.
 */
export async function runImportSweep(ctx: ImportCtx, now: Date): Promise<ImportSweepResult> {
  const { core } = ctx;
  const due = await core.db.pool.query<DueSweep>(
    "select id, organization_id, owner_user_id, kind from app.due_assistant_import_sweeps($1)",
    [now.toISOString()],
  );
  const out: ImportSweepResult = { due: due.rows.length, raw: 0, previews: 0, fileLists: 0, failed: 0 };
  for (const row of due.rows) {
    try {
      const { did, key } = await sweepOne(ctx, row, now);
      if (did === "raw") out.raw += 1;
      else if (did === "preview") out.previews += 1;
      else if (did === "files") out.fileLists += 1;
      if (key) await removeRaw(ctx, key);
    } catch (err) {
      out.failed += 1;
      core.log.warn(
        { importId: row.id, err: { name: (err as Error)?.name } },
        "assistant import sweep: a row failed",
      );
    }
  }
  if (out.due > 0) core.log.info({ ...out }, "assistant import sweep");
  return out;
}
