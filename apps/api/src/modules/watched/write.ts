import { watchedForTurn } from "../../lib/watched-target";

export { watchedForTurn } from "../../lib/watched-target";

import { isOrgCredentialMode, isPerMemberMode, projectFields, type WatchedField } from "@ocw/contracts";
import {
  mcpServers,
  mcpServerTools,
  type Tx,
  watchedRecordChanges,
  watchedRecords,
  withSavepoint,
} from "@ocw/db";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { CanonicalHashError, canonicalHash } from "../../lib/canonical-json";
import { type AccountUse, orgAccountHolds, resolveAccount } from "../connectors";
import { watchAuthority } from "./accounts";
import { changedFields, conflictCard } from "./cards";
import { type CallOutcome, callWith, type ReadOutcome, readRecord } from "./check";
import { emitUpdated, type ServerRow, type WatchedRow } from "./service";
import { refuseTools } from "./tools";

/**
 * Compare-and-set writes to a watched record (07.6-14; AUTO-04, D-04, D-07, P-13; research Pattern 8). The only path
 * that changes an outside record: the Agent Channel route `POST /records/update` (`ocw_record_update`) decides the
 * turn, the taint and the 07.5 approval first, then calls `compareAndSet`, which
 *
 *   1. re-checks the watch's rules (`preflight`: the watch's bot, its write tool, the tool rule of 07.6-07, the
 *      requester's connection and share for per-member connectors, only watched top-level fields);
 *   2. takes the record's write lease (`write_lease_until`, only while the snapshot is still the one the route decided
 *      on and no other write holds a live lease: a second write at the same time is refused `write_in_progress`, never
 *      run over the first; review HI-01), held until the write ends; then re-reads the record and compares its hash
 *      with the stored snapshot. Every comparison read (before and after the write) uses the account the checks read
 *      with (the linker's, under their share: `readRecord`), so a requester whose own account sees another projection
 *      of the record never reads as a change (review LO-02); only the write and the note use the requester's account.
 *      The checks' account unavailable is `watch_paused`. On a mismatch NOTHING is written, a Not saved card with
 *      before → after goes to the
 *      card's thread, and the snapshot moves to the new values (a change made elsewhere is never overwritten);
 *   3. marks the write in progress (`last_written_hash` = the expected result, only while the snapshot is still the
 *      one compared: a check that ran in between and moved it is a conflict too), then calls the write tool with
 *      `{[idArg]: externalRef, …fields}` and, when the record exposes `updated_at` and the tool takes it,
 *      `expectedUpdatedAt` (the ERP's own guard; its refusal is a conflict like ours);
 *   4. re-reads and stores the new snapshot and `last_written_hash` (the next check does not report the bot's own
 *      write), then notes the change back with the watch's note tool when it has one (a note failure never undoes the
 *      write).
 *
 * No transaction is open during an outside call. Audits carry ids, counts and codes only: never a value, a label, the
 * external id or the note.
 */

export type JsonScalar = string | number | boolean | null;
export type RecordChanges = Readonly<Record<string, JsonScalar>>;

export type CasRefusal =
  | "not_watched"
  | "not_connected"
  | "member_account"
  | "no_write_tool"
  | "field_not_watched"
  | "tool_not_allowed"
  | "not_checked"
  | "write_in_progress"
  | "watch_paused"
  | "connector_error";

export type CasResult =
  | { kind: "written"; recordId: string }
  /**
   * 07.40 security review (audit integrity): the write was sent and accepted, but the account it was bound to no longer
   * answers here, so nothing read afterwards was stored, noted or shown. Never a refusal: the write happened.
   */
  | { kind: "written_unverified"; recordId: string }
  | { kind: "conflict"; recordId: string }
  | { kind: "refused"; code: CasRefusal };

/** Each outside call of a write (read, write, read, note) gets this long: four fit the cell's 35 s budget. */
const CALL_TIMEOUT_MS = 8_000;
/** How long a write lease lasts: past the write and the re-read (2 × 8 s), so a crashed API frees the record soon. */
const WRITE_LEASE_MS = 40_000;
/** An ERP's own version guard refusing the write (a stale `expectedUpdatedAt`, an ETag, a 409/412). */
const ERP_CONFLICT = /conflict|changed since|stale|precondition|version mismatch|modified since/iu;
/** The note tool's text argument, by the names ERPs use (the first its schema declares; `text` by default). */
const NOTE_ARGS = ["text", "note", "body", "content", "comment", "message"] as const;

// ---------------------------------------------------------------- pure parts

/** The key of a top-level JSON pointer (`/status` → `status`), or null for the whole record or a nested field. */
export function topLevelKey(pointer: string): string | null {
  if (!pointer.startsWith("/")) return null;
  const token = pointer.slice(1);
  if (token === "" || token.includes("/")) return null;
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

export type WritePlan =
  | { ok: true; fields: Record<string, JsonScalar>; labels: string[] }
  | { ok: false; code: Extract<CasRefusal, "no_write_tool" | "field_not_watched"> };

/**
 * What the write tool receives besides the id: each change must name a watched field (by its pointer) at the top level
 * of the record, never the id argument or the version guard. Labels follow the watch's order.
 */
export function writePlan(
  w: Pick<WatchedRow, "writeTool" | "idArg"> & { fields: readonly WatchedField[] },
  changes: RecordChanges,
): WritePlan {
  if (!w.writeTool) return { ok: false, code: "no_write_tool" };
  const watched = new Map(w.fields.map((f) => [f.pointer, f]));
  const fields: Record<string, JsonScalar> = {};
  const entries = Object.entries(changes);
  if (entries.length === 0) return { ok: false, code: "field_not_watched" };
  for (const [pointer, value] of entries) {
    const key = topLevelKey(pointer);
    if (!watched.has(pointer) || key === null || key === w.idArg || key === "expectedUpdatedAt") {
      return { ok: false, code: "field_not_watched" };
    }
    fields[key] = value;
  }
  const labels = w.fields.filter((f) => Object.hasOwn(changes, f.pointer)).map((f) => f.label);
  return { ok: true, fields, labels };
}

/** "Updated from OCW by Ops helper for Víctor Ruiz: Status, Delivery date" (bounded). */
export function noteText(botName: string, personName: string, labels: readonly string[]): string {
  return `Updated from Tandem by ${botName} for ${personName}: ${labels.join(", ")}`.slice(0, 1000);
}

/** The note tool's text argument from its input schema (`text` when the schema is unknown or names none of them). */
export function noteArgOf(inputSchema: Record<string, unknown> | null | undefined, idArg: string): string {
  const props = inputSchema?.properties;
  if (props && typeof props === "object") {
    for (const name of NOTE_ARGS) if (name !== idArg && Object.hasOwn(props, name)) return name;
  }
  return "text";
}

/** Whether the write tool takes `expectedUpdatedAt` (unknown schema: yes, the plan's rule; a schema without it: no). */
export function takesExpectedUpdatedAt(inputSchema: Record<string, unknown> | null | undefined): boolean {
  const props = inputSchema?.properties;
  if (!props || typeof props !== "object") return true;
  return Object.hasOwn(props, "expectedUpdatedAt");
}

/** The outside calls and the bookkeeping of one compare-and-set (the DB side in `compareAndSet`, fakes in tests). */
export interface CasIo {
  /** The record, read with the account the checks read it with (LO-02). */
  read(): Promise<ReadOutcome>;
  /** The write tool with these arguments. */
  write(args: Record<string, unknown>): Promise<CallOutcome>;
  /** The note tool with this text (only when the watch has one). */
  note(text: string): Promise<CallOutcome>;
  /**
   * Takes the record's write lease, only while the snapshot is still `expected` (else `record_changed`) and no other
   * write holds a live lease (else `write_in_progress`).
   */
  lease(expected: string): Promise<"ok" | "record_changed" | "write_in_progress">;
  /** Gives the lease back (always, after `lease` returned `ok`). */
  release(): Promise<void>;
  /** Marks the write in progress: `last_written_hash` = `predicted`, only while the snapshot is still `expected`. */
  begin(expected: string, predicted: string): Promise<boolean>;
  /** Undoes `begin` after a write that did not happen. */
  abort(predicted: string): Promise<void>;
  /**
   * The record changed elsewhere: the Not saved card and the snapshot moved to `after` (`erp`: the ERP refused).
   * `false`: the account the values were read with no longer answers here, so nothing was stored or posted.
   */
  conflict(
    after: Record<string, unknown>,
    afterHash: string,
    by: "snapshot" | "erp",
  ): Promise<boolean | undefined>;
  /**
   * The write happened: the new snapshot and `last_written_hash`. `false`: the account no longer answers here, so the
   * values read with it were not stored (the write itself is audited).
   */
  written(
    after: Record<string, unknown>,
    afterHash: string,
    fieldCount: number,
  ): Promise<boolean | undefined>;
  /** The note-back's outcome (audited; never undoes the write). */
  noted(ok: boolean, code: string | null): Promise<void>;
}

export interface CasRow {
  externalRef: string;
  idArg: string;
  writeTool: string | null;
  noteTool: string | null;
  fields: readonly WatchedField[];
  snapshotHash: string | null;
}

const refused = (code: CasRefusal): CasResult => ({ kind: "refused", code });
/** The comparison read's code when the checks' account (the linker's) is unavailable to another requester. */
export const WATCH_PAUSED = "watch_paused";

const readRefusal = (r: Extract<ReadOutcome, { ok: false }>): CasResult =>
  refused(
    r.code === WATCH_PAUSED
      ? "watch_paused"
      : r.status === "not_connected"
        ? "not_connected"
        : "connector_error",
  );

function hashOf(record: unknown, fields: readonly WatchedField[]) {
  const projection = projectFields(record, fields);
  return { fields: projection.fields, hash: canonicalHash(projection) };
}

export interface CasOptions {
  botName: string;
  personName: string;
  expectedUpdatedAt: boolean;
  /**
   * 07.40 security review (TOCTOU): the organization account the write is bound to. Every read the compare-and-set
   * relies on must have used exactly this account; any other is refused (never compared, never stored).
   */
  account?: string | null;
}

/** A read the compare-and-set may rely on: ok, and with the bound account when the write is bound to one. */
const readWithBound = (r: ReadOutcome, account: string | null | undefined): ReadOutcome =>
  r.ok && account && r.account?.accountId !== account
    ? { ok: false, status: "error", code: "connector_unavailable" }
    : r;

/** The compare-and-set itself, over `io` (see the file comment for the order). */
export async function runCompareAndSet(
  io: CasIo,
  w: CasRow,
  changes: RecordChanges,
  opts: CasOptions,
): Promise<CasResult> {
  const plan = writePlan(w, changes);
  if (!plan.ok) return refused(plan.code);
  // Nothing seen yet (the first check has not run): there is nothing to compare with, so nothing is written.
  if (w.snapshotHash === null) return refused("not_checked");
  const expected = w.snapshotHash;

  // One write at a time per record (HI-01): another write in flight is never run over, and the outcome of that write
  // is not reported as a change made elsewhere.
  const lease = await io.lease(expected);
  if (lease === "write_in_progress") return refused("write_in_progress");
  // A check moved the snapshot since the route decided: it reported that change, so this is a conflict too.
  if (lease === "record_changed") return { kind: "conflict", recordId: w.externalRef };
  try {
    return await leasedCompareAndSet(io, w, changes, opts, plan, expected);
  } finally {
    await io.release();
  }
}

/** Steps 2 to 4, under the record's write lease. */
async function leasedCompareAndSet(
  io: CasIo,
  w: CasRow,
  changes: RecordChanges,
  opts: CasOptions,
  plan: Extract<WritePlan, { ok: true }>,
  expected: string,
): Promise<CasResult> {
  const before = readWithBound(await io.read(), opts.account);
  if (!before.ok) return readRefusal(before);
  let now: { fields: Record<string, unknown>; hash: string };
  let predicted: string;
  try {
    now = hashOf(before.record, w.fields);
    predicted = canonicalHash({ v: 1, fields: { ...now.fields, ...changes } });
  } catch (err) {
    if (err instanceof CanonicalHashError) return refused("connector_error");
    throw err;
  }
  // Changed elsewhere since the last check: never overwritten (AUTO-04).
  if (now.hash !== expected) {
    if ((await io.conflict(now.fields, now.hash, "snapshot")) === false) return refused("connector_error");
    return { kind: "conflict", recordId: w.externalRef };
  }
  // A check moved the snapshot between our read and now: it reported a change, so this is a conflict too.
  if (!(await io.begin(expected, predicted))) return { kind: "conflict", recordId: w.externalRef };

  const updatedAt = (before.record as { updated_at?: unknown } | null)?.updated_at;
  const args: Record<string, unknown> = {
    ...plan.fields,
    [w.idArg]: w.externalRef,
    ...(opts.expectedUpdatedAt && typeof updatedAt === "string" ? { expectedUpdatedAt: updatedAt } : {}),
  };
  const wrote = await io.write(args);
  if (!wrote.ok) {
    await io.abort(predicted);
    return readRefusal(wrote);
  }
  if (wrote.result.isError) {
    await io.abort(predicted);
    if (!ERP_CONFLICT.test(wrote.result.content)) return refused("connector_error");
    // The ERP's own guard: it changed between our read and the write. Report the new values like any conflict.
    const again = readWithBound(await io.read(), opts.account);
    if (again.ok) {
      try {
        const latest = hashOf(again.record, w.fields);
        if ((await io.conflict(latest.fields, latest.hash, "erp")) === false)
          return refused("connector_error");
      } catch (err) {
        if (!(err instanceof CanonicalHashError)) throw err;
      }
    }
    return { kind: "conflict", recordId: w.externalRef };
  }

  // Written: the new snapshot from a fresh read (the expected values when that read fails).
  const after = readWithBound(await io.read(), opts.account);
  let stored: { fields: Record<string, unknown>; hash: string } = {
    fields: { ...now.fields, ...changes },
    hash: predicted,
  };
  if (after.ok) {
    try {
      stored = hashOf(after.record, w.fields);
    } catch (err) {
      if (!(err instanceof CanonicalHashError)) throw err;
    }
  }
  // The account no longer answers here: the write happened, but nothing read with it is stored and no note is sent.
  if ((await io.written(stored.fields, stored.hash, plan.labels.length)) === false)
    return { kind: "written_unverified", recordId: w.externalRef };

  if (w.noteTool) {
    const noted = await io.note(noteText(opts.botName, opts.personName, plan.labels));
    if (noted.ok && !noted.result.isError) await io.noted(true, null);
    else await io.noted(false, noted.ok ? "note_refused" : noted.code);
  }
  return { kind: "written", recordId: w.externalRef };
}

// ---------------------------------------------------------------- the DB side

const ORG_CUSTODY: ReadonlySet<"org"> = new Set(["org"]);

const rowFields = (w: WatchedRow) => w.fields as unknown as WatchedField[];

/**
 * The watch's rules for one write, inside the caller's transaction (the route's claim transaction, and again before
 * the outside calls): its write tool, the changes, the tool rule (read and write tools still allowed for this bot), the
 * connector on, and for a per-member connector the requester's connection and their share on the board (07.4 D-03:
 * values read with their account land in the shared thread); for an organization-account connector (07.14) the
 * organization's connection instead. Null when every rule holds. The calls themselves go through `callWith`, which
 * picks the credential by the stored mode (the organization's key for the organization modes).
 */
async function prepareRecordWrite(
  tx: Tx,
  p: {
    w: WatchedRow;
    server: ServerRow;
    requesterUserId: string;
    agentId: string;
    changes: RecordChanges;
    connectionId?: string | null;
  },
): Promise<{ code: CasRefusal } | { code: null; connectionId: string | null }> {
  const { w, server } = p;
  if (w.agentId !== p.agentId) return { code: "not_watched" };
  const plan = writePlan({ writeTool: w.writeTool, idArg: w.idArg, fields: rowFields(w) }, p.changes);
  if (!plan.ok) return { code: plan.code };
  // Every workspace connector (organization headers or the organization's own account) is the admin's to switch off.
  if (!isPerMemberMode(server.authMode) && !server.orgEnabled) return { code: "connector_error" };
  const tools = await refuseTools(tx, {
    serverId: server.id,
    agentId: p.agentId,
    readTool: w.readTool,
    otherTools: [w.writeTool],
  });
  if (tools) return { code: "tool_not_allowed" };
  // 07.14 (D-04, D-08): the organization's own account needs no member connection or share, only a usable
  // organization connection. Its refusal is never "connect your account": no member can fix it.
  // 07.40 review MD-03 (D-04): the account the write-back resolves, as the proxy resolves it. 07.40 security review
  // (TOCTOU): that account is returned so the approval and every call of the write are bound to it; a write already
  // bound to one (`connectionId`) holds only while exactly that account still answers, never another.
  if (isOrgCredentialMode(server.authMode)) {
    const base = await watchAuthority(tx, server, p.requesterUserId, w.conversationId, null);
    if (base.code) return base;
    const resolved = await resolveAccount(tx, {
      server,
      userId: p.requesterUserId,
      custodies: ORG_CUSTODY,
      readers: { kind: "conversation", conversationId: w.conversationId },
      surface: "watched_record",
      ...(typeof p.connectionId === "string" ? { boundAccountId: p.connectionId } : {}),
    });
    if (!("account" in resolved) || resolved.account.status !== "connected")
      return { code: "connector_error" };
    return { code: null, connectionId: resolved.account.accountId };
  }
  // The linker must keep the account that provided the snapshot. Other writers use
  // their own account, chosen once and bound to the claim before any network work.
  const linked = p.requesterUserId === w.checkAsUserId;
  if (linked && p.connectionId !== undefined && p.connectionId !== w.checkConnectionId)
    return { code: "member_account" };
  return watchAuthority(
    tx,
    server,
    p.requesterUserId,
    w.conversationId,
    linked ? w.checkConnectionId : p.connectionId,
  );
}

export async function preflight(
  tx: Tx,
  p: Parameters<typeof prepareRecordWrite>[1],
): Promise<CasRefusal | null> {
  return (await prepareRecordWrite(tx, p)).code;
}

export interface CompareAndSetInput {
  organizationId: string;
  /** The exact account that the claim and approval covered. */
  connectionId: string | null;
  watchedRecordId: string;
  /**
   * The snapshot hash the route decided on (and any approval was given against, HI-02): the write happens only while
   * the stored snapshot is still this one (the lease checks it), so a change reported since is a conflict.
   */
  base: string | null;
  requesterUserId: string;
  /** The requester's display name (the note-back). */
  requesterName: string;
  agent: { id: string; displayName: string };
  changes: RecordChanges;
  /** The turn's event (audit metadata only). */
  eventId?: string | null;
}

export interface WriteDeps {
  /** The zone the conflict card's "Detected" time is written in (UTC by default, like the change card). */
  timeZone?: string;
}

export async function compareAndSet(core: Core, deps: WriteDeps, p: CompareAndSetInput): Promise<CasResult> {
  const ctx = { organizationId: p.organizationId, userId: p.requesterUserId };
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const [w] = await tx
      .select()
      .from(watchedRecords)
      .where(eq(watchedRecords.id, p.watchedRecordId))
      .limit(1);
    if (!w) return { ok: false as const, refused: "not_watched" as const };
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, w.mcpServerId)).limit(1);
    if (!server) return { ok: false as const, refused: "not_watched" as const };
    // Before any outside call: every rule again (a grant revoked or a share withdrawn since the route decided).
    const rules = await prepareRecordWrite(tx, {
      connectionId: p.connectionId,
      w,
      server,
      requesterUserId: p.requesterUserId,
      agentId: p.agent.id,
      changes: p.changes,
    });
    if (rules.code) return { ok: false as const, refused: rules.code };
    const noteAllowed =
      w.noteTool !== null &&
      (await refuseTools(tx, {
        serverId: server.id,
        agentId: p.agent.id,
        readTool: w.readTool,
        otherTools: [w.noteTool],
      })) === null;
    const named = [w.writeTool, w.noteTool].filter((t): t is string => t !== null);
    const schemas = new Map(
      (
        await tx
          .select({ name: mcpServerTools.name, inputSchema: mcpServerTools.inputSchema })
          .from(mcpServerTools)
          .where(and(eq(mcpServerTools.serverId, server.id), inArray(mcpServerTools.name, named)))
      ).map((t) => [t.name, t.inputSchema]),
    );
    return { ok: true as const, w, server, noteAllowed, schemas, connectionId: rules.connectionId };
  });
  if (!loaded.ok) return refused(loaded.refused);
  const { w, server, noteAllowed, schemas } = loaded;
  // 07.40 security review (TOCTOU): an organization-account write runs, reads and stores with the one account its
  // rules resolved (the approved one when the route bound it); a per-member write keeps the requester's account.
  const org = isOrgCredentialMode(server.authMode);
  const connectionId = org ? loaded.connectionId : p.connectionId;
  /** Whether the bound organization account still answers for `userId` here (always true for a per-member write). */
  const holds = async (tx: Tx, userId: string) =>
    !org ||
    (connectionId !== null &&
      (await orgAccountHolds(tx, {
        server,
        userId,
        conversationId: w.conversationId,
        accountId: connectionId,
      })));
  /** The linker (whose account the comparison reads used) still resolves to the bound account, in their own lens. */
  const linkerHolds = async () =>
    !org ||
    w.checkAsUserId === p.requesterUserId ||
    core.db.withTenant({ organizationId: p.organizationId, userId: w.checkAsUserId }, (tx) =>
      holds(tx, w.checkAsUserId),
    );
  const fields = rowFields(w);
  const audit = {
    conversationId: w.conversationId,
    cardMessageId: w.cardMessageId,
    agentId: p.agent.id,
    ...(p.eventId ? { eventId: p.eventId } : {}),
  };
  // 07.40 review MD-03 (D-04): the account the last write-back call used (its id, audience and surface), audited.
  let used: AccountUse | undefined;
  const record = (tx: Tx, action: string, metadata: Record<string, unknown>, result?: "denied" | "error") =>
    core.audit.record(tx, {
      action,
      actorKind: "agent",
      actorId: p.agent.id,
      agentId: p.agent.id,
      userId: p.requesterUserId,
      resourceType: "watched_record",
      resourceId: w.id,
      ...(result ? { result } : {}),
      metadata: { ...audit, ...(used ?? {}), ...metadata },
    });
  const call = async (tool: string, args: Record<string, unknown>) => {
    const out = await callWith(core, {
      organizationId: p.organizationId,
      userId: p.requesterUserId,
      connectionId,
      conversationId: w.conversationId,
      server,
      tool,
      arguments: args,
      timeoutMs: CALL_TIMEOUT_MS,
    });
    if (out.account) used = out.account;
    return out;
  };
  const fieldCount = Object.keys(p.changes).length;
  /** This write's lease, while held (its expiry doubles as the owner's token: `release` frees only its own). */
  let held: string | null = null;

  const io: CasIo = {
    // LO-02: compared with the account the snapshot was read with (the checks' own read: the linker's, under their
    // share for a per-member connector), never the requester's, which may see another projection of the record.
    read: async () => {
      const out = await readRecord(core, w, server, { timeoutMs: CALL_TIMEOUT_MS });
      if (!out.ok && out.status === "not_connected" && w.checkAsUserId !== p.requesterUserId) {
        return { ok: false, status: "error", code: WATCH_PAUSED };
      }
      return out;
    },
    write: (args) => call(w.writeTool ?? "", args),
    note: (text) =>
      call(w.noteTool ?? "", {
        [w.idArg]: w.externalRef,
        [noteArgOf(schemas.get(w.noteTool ?? ""), w.idArg)]: text,
      }),
    lease: (expected) =>
      core.db.withTenant(ctx, async (tx) => {
        const until = new Date(Date.now() + WRITE_LEASE_MS).toISOString();
        const taken = await tx
          .update(watchedRecords)
          .set({ writeLeaseUntil: until })
          .where(
            and(
              eq(watchedRecords.id, w.id),
              eq(watchedRecords.snapshotHash, expected),
              or(isNull(watchedRecords.writeLeaseUntil), lte(watchedRecords.writeLeaseUntil, sql`now()`)),
            ),
          )
          .returning({ id: watchedRecords.id });
        if (taken.length > 0) {
          held = until;
          return "ok";
        }
        const [now] = await tx
          .select({ snapshotHash: watchedRecords.snapshotHash })
          .from(watchedRecords)
          .where(eq(watchedRecords.id, w.id))
          .limit(1);
        const code = now && now.snapshotHash === expected ? "write_in_progress" : "record_changed";
        await record(
          tx,
          "watched_record.write_refused",
          { code, ...(code === "record_changed" ? { by: "check" } : {}), fieldCount },
          "denied",
        );
        return code;
      }),
    release: async () => {
      const mine = held;
      if (!mine) return;
      held = null;
      await core.db.withTenant(ctx, (tx) =>
        tx
          .update(watchedRecords)
          .set({ writeLeaseUntil: null })
          .where(and(eq(watchedRecords.id, w.id), eq(watchedRecords.writeLeaseUntil, mine))),
      );
    },
    begin: (expected, predicted) =>
      core.db.withTenant(ctx, async (tx) => {
        const marked = await tx
          .update(watchedRecords)
          .set({ lastWrittenHash: predicted })
          .where(and(eq(watchedRecords.id, w.id), eq(watchedRecords.snapshotHash, expected)))
          .returning({ id: watchedRecords.id });
        if (marked.length === 0) {
          await record(
            tx,
            "watched_record.write_refused",
            { code: "record_changed", by: "check", fieldCount },
            "denied",
          );
        }
        return marked.length > 0;
      }),
    abort: (predicted) =>
      core.db.withTenant(ctx, async (tx) => {
        await tx
          .update(watchedRecords)
          .set({ lastWrittenHash: w.lastWrittenHash })
          .where(and(eq(watchedRecords.id, w.id), eq(watchedRecords.lastWrittenHash, predicted)));
      }),
    conflict: async (after, afterHash, by) => {
      const linker = await linkerHolds();
      return core.db.withTenant(ctx, async (tx) => {
        // 07.40 security review (TOCTOU): values read with an account that no longer answers here are never posted.
        if (!linker || !(await holds(tx, p.requesterUserId))) return false;
        const [locked] = await tx
          .select()
          .from(watchedRecords)
          .where(eq(watchedRecords.id, w.id))
          .for("update")
          .limit(1);
        await record(
          tx,
          "watched_record.write_refused",
          {
            code: "record_changed",
            by,
            fieldCount,
            changedCount: changedFields(fields, (locked?.snapshot ?? {}) as Record<string, unknown>, after)
              .length,
          },
          "denied",
        );
        // Only while the snapshot is still the one compared: a check that moved it already reported the change.
        if (!locked || locked.snapshotHash !== w.snapshotHash || afterHash === locked.snapshotHash) return;
        const now = new Date();
        const before = (locked.snapshot ?? {}) as Record<string, unknown>;
        const card = conflictCard({
          recordId: w.externalRef,
          connectorName: server.name,
          fields,
          before,
          after,
          source: "write",
          detectedAt: now,
          timeZone: deps.timeZone ?? "UTC",
          conversationId: w.conversationId,
          cardMessageId: w.cardMessageId,
          botName: p.agent.displayName,
        });
        let messageId: string;
        try {
          messageId = await withSavepoint(
            tx,
            async (sp) =>
              (
                await core.chatAgent.postAgentMessageIn(sp, {
                  agentId: w.agentId,
                  conversationId: w.conversationId,
                  threadRootId: w.cardMessageId,
                  body: card.summary,
                  idempotencyKey: `watched:${w.id}:conflict:${afterHash}:${w.snapshotHash}`,
                  onBehalfOfUserId: p.requesterUserId,
                  card,
                  cardPlatformOwned: true,
                })
              ).messageId,
            () => true,
          );
        } catch (err) {
          // The bot can no longer post here: the snapshot stays, so the next check reports the change.
          core.log.warn(
            { watchedRecordId: w.id, code: (err as { code?: string })?.code ?? "error" },
            "watched record: conflict card not posted",
          );
          return;
        }
        await tx.insert(watchedRecordChanges).values({
          organizationId: w.organizationId,
          watchedRecordId: w.id,
          detectedAt: now.toISOString(),
          source: "write",
          before,
          after,
          beforeHash: locked.snapshotHash,
          afterHash,
          messageId,
        });
        await tx
          .update(watchedRecords)
          .set({
            snapshot: after,
            snapshotHash: afterHash,
            lastStatus: "changed",
            lastChangedAt: now.toISOString(),
            checkedAt: now.toISOString(),
            // ME-01: an outside state was seen, so an earlier write of the bot no longer stands for the record.
            lastWrittenHash: null,
          })
          .where(eq(watchedRecords.id, w.id));
        await emitUpdated(core, tx, w);
        return true;
      });
    },
    written: async (after, afterHash, count) => {
      const linker = await linkerHolds();
      return core.db.withTenant(ctx, async (tx) => {
        // 07.40 security review (TOCTOU, audit integrity): the write happened and is audited as written (unverified),
        // never as refused; nothing read with an account that no longer answers here is stored. `last_written_hash`
        // from `begin` keeps the next check from reporting the bot's own write.
        if (!linker || !(await holds(tx, p.requesterUserId))) {
          await record(tx, "watched_record.written", { fieldCount: count, verified: false });
          return false;
        }
        const now = new Date().toISOString();
        const moved = await tx
          .update(watchedRecords)
          .set({
            snapshot: after,
            snapshotHash: afterHash,
            lastWrittenHash: afterHash,
            lastStatus: "ok",
            checkedAt: now,
          })
          .where(
            and(
              eq(watchedRecords.id, w.id),
              inArray(watchedRecords.snapshotHash, [w.snapshotHash ?? "", afterHash]),
            ),
          )
          .returning({ id: watchedRecords.id });
        // A check reported someone else's change after our write: its snapshot stays, our write is still remembered.
        if (moved.length === 0) {
          await tx
            .update(watchedRecords)
            .set({ lastWrittenHash: afterHash })
            .where(eq(watchedRecords.id, w.id));
        }
        await record(tx, "watched_record.written", { fieldCount: count });
        await emitUpdated(core, tx, w);
        return true;
      });
    },
    noted: (ok, code) =>
      core.db.withTenant(ctx, (tx) =>
        ok
          ? record(tx, "watched_record.note_written", {})
          : record(tx, "watched_record.note_failed", { code: code ?? "error" }, "error"),
      ),
  };

  const out = await runCompareAndSet(
    {
      ...io,
      note: noteAllowed ? io.note : async () => ({ ok: false, status: "error", code: "tool_not_allowed" }),
    },
    {
      externalRef: w.externalRef,
      idArg: w.idArg,
      writeTool: w.writeTool,
      noteTool: w.noteTool,
      fields,
      // The decided base, not the row as re-read here: a snapshot moved in between fails the lease (a conflict).
      snapshotHash: p.base,
    },
    p.changes,
    {
      botName: p.agent.displayName,
      personName: p.requesterName,
      expectedUpdatedAt: takesExpectedUpdatedAt(schemas.get(w.writeTool ?? "")),
      // The comparison reads (the linker's) must have used the account the write is bound to.
      ...(org ? { account: connectionId } : {}),
    },
  );
  if (out.kind === "refused") {
    await core.db.withTenant(ctx, (tx) =>
      record(tx, "watched_record.write_refused", { code: out.code, fieldCount }, "denied"),
    );
  }
  return out;
}

/** What the Agent Channel route uses (injected: the agent-channel module never imports this one, no module cycle). */
export interface RecordWrites {
  watchedForTurn: typeof watchedForTurn;
  preflight: typeof prepareRecordWrite;
  compareAndSet(p: CompareAndSetInput): Promise<CasResult>;
}

export function createRecordWrites(core: Core, deps: WriteDeps = {}): RecordWrites {
  return {
    watchedForTurn,
    preflight: prepareRecordWrite,
    compareAndSet: (p) => compareAndSet(core, deps, p),
  };
}
