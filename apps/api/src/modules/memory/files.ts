import {
  detectSensitive,
  EventTypes,
  isUnderFolder,
  MEMORY_LIMITS,
  MEMORY_ROOT_FILE,
  type MemoryActor as MemoryActorDto,
  type MemoryChangedEvent,
  type MemoryFile,
  type MemoryFileMeta,
  type MemoryRevision,
  type MemoryRevisionMeta,
  type MemoryRevisionOp,
  type MemorySpill,
  memoryPathKey,
  PROFILE_FILE_NAME,
  parseMemoryFolder,
  parseMemoryPath,
} from "@ocw/contracts";
import {
  agents,
  approvalRequests,
  memoryFileRevisions,
  memoryFiles,
  memoryProposals,
  memorySpillLinks,
  orgMembers,
  type Tx,
  withSavepoint,
} from "@ocw/db";
import { diffLines } from "diff";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { AuthzDeniedError, loadRules, memoryResource, type PermissionService } from "../organization";
import {
  anyReadDeny,
  asActor,
  capabilitiesOf,
  decideMemory,
  filterReadable,
  isPersonalLike,
  type MemoryActor,
  organizationWide,
  personalOwnerOf,
  withPersonalOwner,
} from "./access";
import { rootReferences } from "./growth-index";
import { planRootSpill, type RootSpill, requireContainedRead } from "./growth-spill";
import { directoryReaders, filterPersonPaths, personPathId } from "./person-path";
import {
  createRootFile,
  type LoadedScope,
  liveFileCount,
  loadScope,
  memoryNotFound,
  readableScopes,
} from "./scopes";

/**
 * Memory files (D-01, MEM-01, MEM-02): optimistic versions, one append-only revision and one audit row per change,
 * secrets refused on every write (principle 8, Pitfall 8), per-path decisions by the resolver (MEM-07). Audit rows
 * and events carry ids, versions and byte counts only: a path is content too (Pitfall 3).
 *
 * `withPersonalOwner` (access.ts) is how an agent or an approved apply reads through the human it acts for; this module
 * never calls it for anyone else.
 */
export { withPersonalOwner };

type FileRow = typeof memoryFiles.$inferSelect;
type RevisionRow = typeof memoryFileRevisions.$inferSelect;

export interface FilesDeps {
  core: Core;
  perms: PermissionService;
  /** Closes the approvals of the proposals a forget removes (the gone path, WINDOWS 144). */
  approvals: Pick<ApprovalService, "closeGone">;
}

export type WriteFileOp =
  | {
      op: "create";
      scopeId: string;
      path: string;
      content: string;
      /**
       * 07.26 (D-17, D-57): the content came from outside the workspace (an assistant import); stored on the file and on
       * every revision. Sticky: no other op sets or clears it, except a restore (file OR revision) and `review`.
       */
      outsideContent?: true;
      /** Set only by a server-bound preview or a two-file approval. */
      spill?: MemorySpill;
    }
  | { op: "update"; fileId: string; content: string; expectedVersion: number; spill?: MemorySpill }
  | { op: "rename"; fileId: string; path: string; expectedVersion: number }
  | { op: "delete"; fileId: string; expectedVersion: number }
  | { op: "restore"; fileId: string; version: number; expectedVersion: number }
  /** 07.26 (D-17, D-57): the person's Mark as reviewed clears the outside-content flag (users only, audited). */
  | { op: "review"; fileId: string };

// ---------------------------------------------------------------- domain errors (contracts MemoryErrorCode)

export const pathInvalid = (reason: string) =>
  new HttpError(400, "memory_path_invalid", `This is not a valid memory path (${reason})`, { reason });
const versionConflict = (currentVersion: number) =>
  new HttpError(409, "memory_version_conflict", "This file changed since you opened it", { currentVersion });
const pathExists = () => conflict("A file with this name already exists here", "memory_path_exists");
const rootFile = () =>
  conflict(`${MEMORY_ROOT_FILE} can be edited but not renamed or deleted`, "memory_root_file");
const scopeFull = () =>
  conflict(
    `This memory is full (${MEMORY_LIMITS.filesPerScope.toLocaleString("en")} files)`,
    "memory_scope_full",
  );
const tooLarge = () => new HttpError(413, "memory_file_too_large", "The file would be over 256 KB");
/** 07.26 (D-07): the code the profile card shares (`PROFILE_REFUSAL_CODES`), with the size the text has. */
const profileTooLarge = (bytes: number) =>
  new HttpError(422, "profile_too_large", `The profile is over ${MEMORY_LIMITS.profileBytes / 1024} KB`, {
    bytes,
    limit: MEMORY_LIMITS.profileBytes,
  });
/** 07.26 (D-56): only the person writes their profile outside the card. */
const profileCardOnly = () =>
  conflict("Only the person writes their profile, through the profile card", "profile_card_only");
/** 07.26 (D-49): outside content never lands in a file the turn loader injects. */
const outsideContentRoot = () =>
  new HttpError(
    422,
    "outside_content_root",
    `Imported content can't become ${MEMORY_ROOT_FILE} or ${PROFILE_FILE_NAME}. Mark it as reviewed first.`,
  );

export function parsePathOrThrow(input: string): string {
  const r = parseMemoryPath(input);
  if (!r.ok) throw pathInvalid(r.reason);
  return r.path;
}

function parseFolderOrThrow(input: string): string {
  const r = parseMemoryFolder(input);
  if (!r.ok) throw pathInvalid(r.reason);
  return r.folder;
}

const ROOT_KEY = memoryPathKey(MEMORY_ROOT_FILE);
/** The scope's root file (`MEMORY.md` at the root, any casing); `sub/MEMORY.md` is an ordinary file. */
export const isRootPath = (path: string) => memoryPathKey(path) === ROOT_KEY;

const PROFILE_KEY = memoryPathKey(PROFILE_FILE_NAME);
/** 07.26 (D-07): the profile (`PROFILE.md` at the scope root, any casing); `sub/PROFILE.md` is an ordinary file. */
export function isProfileRootPath(path: string): boolean {
  return memoryPathKey(path) === PROFILE_KEY;
}

/** 07.26 (D-49): the files a turn loader may inject (the two root files), which never hold outside content. */
export function isFlagRootPath(path: string): boolean {
  return isRootPath(path) || isProfileRootPath(path);
}

const byteLength = (s: string) => Buffer.byteLength(s, "utf8");

function assertSize(content: string): number {
  const bytes = byteLength(content);
  if (bytes > MEMORY_LIMITS.fileBytes) throw tooLarge();
  return bytes;
}

/**
 * Detector layer 1 on what the write adds (the whole text when `lines` is omitted): a secret blocks with masked samples
 * and line numbers only (never the value). Every actor, `approved` included.
 */
export function assertNoSecret(content: string, lines?: readonly number[]): void {
  if (lines !== undefined && lines.length === 0) return;
  const { findings } = detectSensitive(content, lines ? { lines } : undefined);
  const block = findings.filter((f) => f.severity === "block");
  if (block.length > 0) {
    throw new HttpError(
      422,
      "secret_detected",
      "This looks like a secret. Secrets can't be stored in memory.",
      {
        findings: block,
      },
    );
  }
}

/**
 * 07.26 (D-07, D-54, D-56): the rule for the root `PROFILE.md` of a personal scope, whoever writes it: at most
 * `MEMORY_LIMITS.profileBytes` (422 `profile_too_large`) and no secret anywhere in the text (422 `secret_detected`),
 * then only the person (actor `user`; 409 `profile_card_only` otherwise). Size and secrets first, so every actor gets
 * the same refusal for the same text. Any other file, and a shared scope's `PROFILE.md`, is not checked here.
 */
export function assertProfileWrite(
  target: { personal: boolean; path: string; actorKind: MemoryActor["kind"] },
  content: string,
): void {
  if (!target.personal || !isProfileRootPath(target.path)) return;
  const bytes = byteLength(content);
  if (bytes > MEMORY_LIMITS.profileBytes) throw profileTooLarge(bytes);
  assertNoSecret(content);
  if (target.actorKind !== "user") throw profileCardOnly();
}

/** 07.26 (D-49): a flagged file never is (nor becomes) a root file: 422 `outside_content_root`. */
export function assertNotFlaggedRoot(path: string, flagged: boolean): void {
  if (flagged && isFlagRootPath(path)) throw outsideContentRoot();
}

// ---------------------------------------------------------------- line changes (`diff`)

const countLines = (s: string) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
/** Bounds Myers' edit distance: past it a change counts as a full replacement (no quadratic work on 256 KiB). */
const MAX_EDIT_LENGTH = 2_000;

/** `+N −M` and the 1-based numbers of the added lines in `after`. */
export function lineChanges(
  before: string,
  after: string,
): { added: number; removed: number; addedLines: number[] } {
  const changes = diffLines(before, after, { maxEditLength: MAX_EDIT_LENGTH });
  if (!changes) {
    const added = countLines(after);
    return { added, removed: countLines(before), addedLines: range(1, added) };
  }
  let line = 1;
  let added = 0;
  let removed = 0;
  const addedLines: number[] = [];
  for (const c of changes) {
    if (c.added) {
      addedLines.push(...range(line, c.count));
      added += c.count;
      line += c.count;
    } else if (c.removed) {
      removed += c.count;
    } else {
      line += c.count;
    }
  }
  return { added, removed, addedLines };
}

// ---------------------------------------------------------------- database errors

function pgError(err: unknown): { code?: string; constraint?: string } | undefined {
  const e = err as { code?: unknown; constraint?: unknown; cause?: { code?: unknown; constraint?: unknown } };
  const src = typeof e?.code === "string" ? e : typeof e?.cause?.code === "string" ? e.cause : undefined;
  return src ? { code: src.code as string, constraint: src.constraint as string | undefined } : undefined;
}

/**
 * Runs a write and never lets a driver error escape as is: drizzle's message lists the query parameters (paths and
 * content) and PostgreSQL's detail quotes the failing row, and the error handler logs a 500 with its message. The
 * unique path index becomes `memory_path_exists`; anything else becomes a parameter-free error.
 */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const pg = pgError(err);
    if (!pg && !(err instanceof Error && err.name === "DrizzleQueryError")) throw err;
    if (pg?.code === "23505" && pg.constraint === "memory_files_scope_path_uq") throw pathExists();
    throw new Error(
      `memory query failed${pg?.code && /^[0-9A-Z]{5}$/.test(pg.code) ? ` (sqlstate ${pg.code})` : ""}`,
    );
  }
}

const lock = (tx: Tx, key: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);

/** Acquire this before any per-file row lock when a single operation touches several files. */
export const lockMemoryScope = (tx: Tx, scopeId: string) => lock(tx, `memory:scope:${scopeId}`);

// ---------------------------------------------------------------- actors: authorship, audit, display

interface Authorship {
  kind: "user" | "agent" | "system";
  id: string | null;
  onBehalfOf: string | null;
  approvalRequestId: string | null;
}

function authorship(actor: MemoryActor): Authorship {
  switch (actor.kind) {
    case "user":
      return { kind: "user", id: actor.userId, onBehalfOf: null, approvalRequestId: null };
    case "agent":
      return {
        kind: "agent",
        id: actor.agentId,
        onBehalfOf: actor.onBehalfOfUserId,
        approvalRequestId: null,
      };
    case "system":
      return { kind: "system", id: null, onBehalfOf: null, approvalRequestId: null };
    case "approved":
      return actor.agentId
        ? {
            kind: "agent",
            id: actor.agentId,
            onBehalfOf: actor.onBehalfOfUserId,
            approvalRequestId: actor.approvalRequestId,
          }
        : {
            kind: "system",
            id: null,
            onBehalfOf: actor.onBehalfOfUserId,
            approvalRequestId: actor.approvalRequestId,
          };
  }
}

function auditActor(actor: MemoryActor) {
  switch (actor.kind) {
    case "user":
      return { actorKind: "user" as const, actorId: actor.userId, userId: actor.userId };
    case "agent":
      return {
        actorKind: "agent" as const,
        actorId: actor.agentId,
        agentId: actor.agentId,
        userId: actor.onBehalfOfUserId,
        clientKind: "agent",
      };
    case "approved":
      return actor.agentId
        ? {
            actorKind: "agent" as const,
            actorId: actor.agentId,
            agentId: actor.agentId,
            userId: actor.onBehalfOfUserId,
          }
        : { actorKind: "system" as const, actorId: null, userId: actor.onBehalfOfUserId };
    case "system":
      return { actorKind: "system" as const, actorId: null };
  }
}

type Who = { kind: "user" | "agent" | "system"; id: string | null; onBehalfOf: string | null };

/** Display names for authors in two queries (members, bots); people who left and deleted bots keep a neutral name. */
async function directory(tx: Tx, whos: readonly Who[]): Promise<(w: Who) => MemoryActorDto> {
  const userIds = new Set<string>();
  const agentIds = new Set<string>();
  for (const w of whos) {
    if (w.kind === "user" && w.id) userIds.add(w.id);
    if (w.kind === "agent" && w.id) agentIds.add(w.id);
    if (w.onBehalfOf) userIds.add(w.onBehalfOf);
  }
  const people = userIds.size
    ? await tx
        .select({ id: orgMembers.userId, name: orgMembers.displayName })
        .from(orgMembers)
        .where(inArray(orgMembers.userId, [...userIds]))
    : [];
  const bots = agentIds.size
    ? await tx
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(inArray(agents.id, [...agentIds]))
    : [];
  const personName = new Map(people.map((p) => [p.id, p.name]));
  const botName = new Map(bots.map((b) => [b.id, b.name]));
  const person = (id: string) => personName.get(id) ?? "Former member";
  return (w) => ({
    kind: w.kind,
    id: w.id,
    displayName:
      w.kind === "system"
        ? "Workspace"
        : w.kind === "agent"
          ? (botName.get(w.id ?? "") ?? "Deleted bot")
          : person(w.id ?? ""),
    onBehalfOf: w.onBehalfOf ? { id: w.onBehalfOf, displayName: person(w.onBehalfOf) } : null,
  });
}

const fileWho = (f: FileRow): Who => ({
  kind: f.updatedByKind,
  id: f.updatedById,
  onBehalfOf: f.onBehalfOfUserId,
});
const revisionWho = (r: RevisionRow): Who => ({
  kind: r.authorKind,
  id: r.authorId,
  onBehalfOf: r.onBehalfOfUserId,
});

const iso = (v: string) => new Date(v).toISOString();

function toMeta(f: FileRow, who: (w: Who) => MemoryActorDto): MemoryFileMeta {
  return {
    id: f.id,
    scopeId: f.scopeId,
    path: f.path,
    version: f.version,
    bytes: f.bytes,
    updatedAt: iso(f.updatedAt),
    updatedBy: who(fileWho(f)),
    // 07.26 (D-17): every DTO says it, true or false.
    outsideContent: f.outsideContent,
  };
}

type Approvers = ReadonlyMap<string, { id: string; displayName: string }>;

function toRevisionMeta(
  r: RevisionRow,
  who: (w: Who) => MemoryActorDto,
  approvers: Approvers,
): MemoryRevisionMeta {
  return {
    version: r.version,
    op: r.op,
    path: r.path,
    linesAdded: r.linesAdded,
    linesRemoved: r.linesRemoved,
    author: who(revisionWho(r)),
    approvalRequestId: r.approvalRequestId,
    approvedBy: r.approvalRequestId ? (approvers.get(r.approvalRequestId) ?? null) : null,
    createdAt: iso(r.createdAt),
  };
}

/** Who decided the approvals that wrote these revisions ("Approved by {person}", 07.2-13). */
async function approversOf(tx: Tx, rows: readonly RevisionRow[]): Promise<Approvers> {
  const ids = [...new Set(rows.flatMap((r) => (r.approvalRequestId ? [r.approvalRequestId] : [])))];
  if (ids.length === 0) return new Map();
  const decided = await tx
    .select({ id: approvalRequests.id, decidedBy: approvalRequests.decidedBy })
    .from(approvalRequests)
    .where(inArray(approvalRequests.id, ids));
  const who = await directory(
    tx,
    decided.flatMap((d) =>
      d.decidedBy ? [{ kind: "user" as const, id: d.decidedBy, onBehalfOf: null }] : [],
    ),
  );
  const out = new Map<string, { id: string; displayName: string }>();
  for (const d of decided) {
    if (!d.decidedBy) continue;
    out.set(d.id, {
      id: d.decidedBy,
      displayName: who({ kind: "user", id: d.decidedBy, onBehalfOf: null }).displayName,
    });
  }
  return out;
}

// ---------------------------------------------------------------- the service functions

export function createFileOps(d: FilesDeps) {
  const { core, perms } = d;

  async function requireRead(tx: Tx, actor: MemoryActor, scope: LoadedScope, path?: string): Promise<void> {
    if (!(await decideMemory(perms, tx, actor, "memory.read", scope.facts, path)).allowed)
      throw memoryNotFound();
  }

  /** 403 with the resolver's denial (audited by the error handler); callers already proved the actor may read. */
  async function requireWrite(tx: Tx, actor: MemoryActor, scope: LoadedScope, path: string): Promise<void> {
    const r = await decideMemory(perms, tx, actor, "memory.write", scope.facts, path);
    if (!r.allowed && r.denial.permission === "member.read") throw memoryNotFound();
    if (!r.allowed) throw new AuthzDeniedError(r.denial);
  }

  async function loadLiveFile(tx: Tx, fileId: string): Promise<FileRow> {
    const [f] = await tx
      .select()
      .from(memoryFiles)
      .where(and(eq(memoryFiles.id, fileId), isNull(memoryFiles.deletedAt)))
      .limit(1);
    if (!f) throw memoryNotFound();
    return f;
  }

  async function findByPath(
    tx: Tx,
    scopeId: string,
    path: string,
    exceptId?: string,
  ): Promise<FileRow | null> {
    const [f] = await tx
      .select()
      .from(memoryFiles)
      .where(
        and(
          eq(memoryFiles.scopeId, scopeId),
          isNull(memoryFiles.deletedAt),
          sql`lower(${memoryFiles.path}) = lower(${path})`,
          ...(exceptId ? [ne(memoryFiles.id, exceptId)] : []),
        ),
      )
      .limit(1);
    return f ?? null;
  }

  /** A readable live file and its scope, or 404 (missing, deleted, another tenant's, or not readable). */
  async function readable(tx: Tx, actor: MemoryActor, fileId: string) {
    const file = await loadLiveFile(tx, fileId);
    const scope = await loadScope(tx, file.scopeId);
    await requireRead(tx, actor, scope, file.path);
    return { file, scope };
  }

  async function toFile(tx: Tx, actor: MemoryActor, scope: LoadedScope, f: FileRow): Promise<MemoryFile> {
    const who = await directory(tx, [fileWho(f)]);
    const root = isRootPath(f.path);
    const references =
      root && actor.kind === "user" ? await rootReferences(perms, tx, actor, scope.row.id, f.id) : [];
    return {
      ...(root && f.bytes > MEMORY_LIMITS.turnFileBytes ? { overflow: true } : {}),
      ...(references.length ? { references } : {}),
      ...toMeta(f, who),
      content: f.content,
      viewerCan: await capabilitiesOf(perms, tx, actor, scope.facts, f.path),
    };
  }

  async function recordChange(
    tx: Tx,
    actor: MemoryActor,
    action: string,
    scope: LoadedScope,
    f: FileRow,
  ): Promise<void> {
    await core.audit.record(tx, {
      action,
      resourceType: "memory_file",
      resourceId: f.id,
      ...auditActor(actor),
      metadata: {
        scopeId: scope.row.id,
        scopeKind: scope.row.kind,
        fileId: f.id,
        version: f.version,
        bytes: f.bytes,
        actorKind: actor.kind,
        ...(actor.kind === "approved" ? { approvalRequestId: actor.approvalRequestId } : {}),
      },
    });
    await announceChange(tx, scope, f);
  }

  /**
   * `memory.changed {scopeId, fileId, version}`, ids only (never a path or content, Pitfall 7), to exactly who may read
   * the file now: private memory to its owner; organization-wide memory nobody is denied on that path once on the
   * organization's stream; any other shared memory on the `user:` stream of each reader of (scope, path), folder rules
   * included (WINDOWS 157, the unit personas' pattern). Viewers refetch and still rely on 409 for conflicts.
   */
  async function announceChange(tx: Tx, scope: LoadedScope, f: FileRow): Promise<void> {
    const ev: MemoryChangedEvent = { scopeId: scope.row.id, fileId: f.id, version: f.version };
    for (const topic of await changeTopicsOf(tx, scope, f.path)) {
      await core.realtime.appendEvent(tx, topic, EventTypes.memoryChanged, ev);
    }
  }

  /**
   * The streams a change of `path` in `scope` is announced on (`announceChange`): the owner's `user:` stream, the
   * organization's, or each reader's `user:` stream in ascending id order (the stream lock order, 07.5-16 / #224).
   */
  async function changeTopicsOf(tx: Tx, scope: LoadedScope, path: string): Promise<string[]> {
    const owner = scope.row.personalOwnerUserId;
    if (owner) return [`user:${owner}`];
    if (
      !personPathId(path) &&
      organizationWide(scope.facts) &&
      !anyReadDeny(await loadRules(tx), memoryResource(scope.facts, path, null))
    ) {
      return [`org:${scope.row.organizationId}`];
    }
    const readers = await perms.usersAllowed(tx, {
      candidates: "members",
      permission: "memory.read",
      resourceFor: (userId) => memoryResource(scope.facts, path, { kind: "user", id: userId }),
    });
    const visible = personPathId(path) ? await directoryReaders(perms, tx, readers) : readers;
    return [...visible].sort().map((userId) => `user:${userId}`);
  }

  /** `changeTopicsOf` by scope id: what an approved proposal's apply will announce on (taken up front, #224). */
  async function changeTopics(tx: Tx, scopeId: string, path: string): Promise<string[]> {
    return changeTopicsOf(tx, await loadScope(tx, scopeId), path);
  }

  async function addRevision(
    tx: Tx,
    f: FileRow,
    op: MemoryRevisionOp,
    changes: { added: number; removed: number },
    a: Authorship,
  ): Promise<void> {
    await guarded(() =>
      tx.insert(memoryFileRevisions).values({
        // 07.26 (D-17): each revision keeps the file's outside-content flag as of that version.
        outsideContent: f.outsideContent,
        organizationId: f.organizationId,
        fileId: f.id,
        scopeId: f.scopeId,
        version: f.version,
        op,
        path: f.path,
        content: f.content,
        linesAdded: changes.added,
        linesRemoved: changes.removed,
        authorKind: a.kind,
        authorId: a.id,
        onBehalfOfUserId: a.onBehalfOf,
        approvalRequestId: a.approvalRequestId,
      }),
    );
  }

  /**
   * 07.26 (D-49, D-54): what a file may be after a write, checked on its final path, content and flag (create and every
   * change but a delete): the profile rule, then no outside content in a root file.
   */
  function assertFinalState(
    actor: MemoryActor,
    scope: LoadedScope,
    f: { path: string; content: string; outsideContent: boolean },
  ): void {
    assertProfileWrite(
      { personal: scope.row.kind === "personal", path: f.path, actorKind: actor.kind },
      f.content,
    );
    assertNotFlaggedRoot(f.path, f.outsideContent);
  }

  /** Scope before path for every writer. A caller may already hold the scope for a larger patch. */
  async function lockPaths(tx: Tx, scopeId: string, ...paths: string[]) {
    await lockMemoryScope(tx, scopeId);
    for (const key of [...new Set(paths.map(memoryPathKey))].sort())
      await lock(tx, `memory:file:${scopeId}:${key}`);
  }

  async function prepareSpill(
    tx: Tx,
    actor: MemoryActor,
    scope: LoadedScope,
    path: string,
    content: string,
    bound?: MemorySpill,
  ): Promise<RootSpill | null> {
    const planned = planRootSpill(path, content, bound?.path);
    if (bound && (!planned || planned.spill.content !== bound.content))
      throw conflict("This preview changed", "memory_version_conflict");
    if (!planned) return null;
    if (actor.kind === "approved" && !bound)
      throw conflict("This change needs a new approval", "memory_version_conflict");
    const { head, spill } = planned;
    await lockPaths(tx, scope.row.id, path, spill.path);
    await requireRead(tx, actor, scope, path);
    await requireWrite(tx, actor, scope, path);
    await requireRead(tx, actor, scope, spill.path);
    await requireWrite(tx, actor, scope, spill.path);
    await requireContainedRead(tx, path, spill.path);
    if (await findByPath(tx, scope.row.id, spill.path)) throw pathExists();
    assertNoSecret(content);
    assertNoSecret(head);
    assertNoSecret(spill.content);
    return planned;
  }

  async function saveContinuation(
    tx: Tx,
    actor: MemoryActor,
    scope: LoadedScope,
    root: FileRow,
    plan: RootSpill,
  ) {
    const topic = await createFile(tx, actor, scope, plan.spill.path, plan.spill.content);
    await guarded(() =>
      tx.insert(memorySpillLinks).values({
        organizationId: root.organizationId,
        scopeId: root.scopeId,
        rootFileId: root.id,
        rootVersion: root.version,
        topicFileId: topic.id,
        topicVersion: topic.version,
      }),
    );
  }

  /** A new file (checks done by the caller: decisions; here: size, secrets, uniqueness, the scope's file limit). */
  async function createFile(
    tx: Tx,
    actor: MemoryActor,
    scope: LoadedScope,
    path: string,
    content: string,
    opts: { outsideContent?: true; spill?: MemorySpill } = {},
  ): Promise<FileRow> {
    assertSize(content);
    assertNoSecret(content);
    assertFinalState(actor, scope, { path, content, outsideContent: opts.outsideContent === true });
    await lockPaths(tx, scope.row.id, path);
    if (await findByPath(tx, scope.row.id, path)) throw pathExists();
    const plan = await prepareSpill(tx, actor, scope, path, content, opts.spill);
    if ((await liveFileCount(tx, scope.row.id)) + (plan ? 2 : 1) > MEMORY_LIMITS.filesPerScope)
      throw scopeFull();
    const body = plan?.head ?? content;
    const bytes = byteLength(body);
    const a = authorship(actor);
    const [file] = await guarded(() =>
      tx
        .insert(memoryFiles)
        .values({
          organizationId: scope.row.organizationId,
          scopeId: scope.row.id,
          path,
          content: body,
          version: 1,
          bytes,
          outsideContent: opts.outsideContent === true,
          updatedByKind: a.kind,
          updatedById: a.id,
          onBehalfOfUserId: a.onBehalfOf,
        })
        .returning(),
    );
    if (!file) throw new Error("memory file insert failed");
    await addRevision(tx, file, "create", lineChanges("", body), a);
    await recordChange(tx, actor, "memory.file_created", scope, file);
    if (plan) await saveContinuation(tx, actor, scope, file, plan);
    return file;
  }

  /**
   * The conditional update every change goes through (T-07.2-08-03): `WHERE version = expected AND deleted_at IS NULL`;
   * a lost race is a 409 with the version that won. The outside-content flag is never touched here except by a restore
   * (`next.outsideContent`, file OR revision): sticky by construction (07.26 D-57).
   */
  async function changeFile(
    tx: Tx,
    actor: MemoryActor,
    scope: LoadedScope,
    file: FileRow,
    expectedVersion: number,
    next: {
      content?: string;
      path?: string;
      deleted?: boolean;
      outsideContent?: boolean;
      spill?: MemorySpill;
    },
    op: MemoryRevisionOp,
    action: string,
    changes: { added: number; removed: number },
  ): Promise<FileRow> {
    if (file.version !== expectedVersion) throw versionConflict(file.version);
    const original = next.content ?? file.content;
    const path = next.path ?? file.path;
    if (!next.deleted) {
      assertFinalState(actor, scope, {
        path,
        content: original,
        outsideContent: next.outsideContent ?? file.outsideContent,
      });
    }
    const plan = next.deleted ? null : await prepareSpill(tx, actor, scope, path, original, next.spill);
    if (plan) {
      if (
        actor.kind !== "approved" &&
        isRootPath(file.path) &&
        file.bytes > MEMORY_LIMITS.turnFileBytes &&
        !isPersonalLike(scope.facts)
      )
        throw conflict("Organize this shared file through a proposal.", "memory_approval_required");
      await requireContainedRead(tx, file.path, path);
      if ((await liveFileCount(tx, scope.row.id)) >= MEMORY_LIMITS.filesPerScope) throw scopeFull();
    }
    const content = plan?.head ?? original;
    const a = authorship(actor);
    const [updated] = await guarded(() =>
      tx
        .update(memoryFiles)
        .set({
          content,
          path: next.path ?? file.path,
          bytes: byteLength(content),
          version: sql`${memoryFiles.version} + 1`,
          ...(next.deleted ? { deletedAt: sql`now()` } : {}),
          ...(next.outsideContent === undefined ? {} : { outsideContent: next.outsideContent }),
          updatedByKind: a.kind,
          updatedById: a.id,
          onBehalfOfUserId: a.onBehalfOf,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(memoryFiles.id, file.id),
            eq(memoryFiles.version, expectedVersion),
            isNull(memoryFiles.deletedAt),
          ),
        )
        .returning(),
    );
    if (!updated) {
      const [current] = await tx
        .select({ version: memoryFiles.version, deletedAt: memoryFiles.deletedAt })
        .from(memoryFiles)
        .where(eq(memoryFiles.id, file.id))
        .limit(1);
      if (!current || current.deletedAt !== null) throw memoryNotFound();
      throw versionConflict(current.version);
    }
    await addRevision(tx, updated, op, plan ? lineChanges(file.content, content) : changes, a);
    await recordChange(tx, actor, action, scope, updated);
    if (plan) await saveContinuation(tx, actor, scope, updated, plan);
    return updated;
  }

  async function writeFile(parent: Tx, actor: MemoryActor, op: WriteFileOp): Promise<MemoryFile | null> {
    return withSavepoint(
      parent,
      (tx) => writeLocked(tx, actor, op),
      () => true,
    );
  }

  async function writeLocked(tx: Tx, actor: MemoryActor, op: WriteFileOp): Promise<MemoryFile | null> {
    return asActor(tx, actor, async () => {
      if (op.op === "create") {
        const path = parsePathOrThrow(op.path);
        const scope = await loadScope(tx, op.scopeId);
        await lockPaths(tx, scope.row.id, path);
        await requireRead(tx, actor, scope);
        await requireWrite(tx, actor, scope, path);
        const file = await createFile(tx, actor, scope, path, op.content, {
          ...(op.outsideContent === true ? { outsideContent: true as const } : {}),
          ...(op.spill ? { spill: op.spill } : {}),
        });
        return toFile(tx, actor, scope, file);
      }
      const before = await loadLiveFile(tx, op.fileId);
      await lockPaths(
        tx,
        before.scopeId,
        before.path,
        ...(op.op === "rename" ? [parsePathOrThrow(op.path)] : []),
      );
      if (op.op === "review") return markReviewed(tx, actor, op.fileId);

      const { file, scope } = await readable(tx, actor, op.fileId);
      await requireWrite(tx, actor, scope, file.path);
      switch (op.op) {
        case "update": {
          assertSize(op.content);
          const changes = lineChanges(file.content, op.content);
          if (file.version === op.expectedVersion) assertNoSecret(op.content, changes.addedLines);
          const updated = await changeFile(
            tx,
            actor,
            scope,
            file,
            op.expectedVersion,
            { content: op.content, ...(op.spill ? { spill: op.spill } : {}) },
            "update",
            "memory.file_updated",
            changes,
          );
          return toFile(tx, actor, scope, updated);
        }
        case "rename": {
          const path = parsePathOrThrow(op.path);
          if (isRootPath(file.path)) throw rootFile();
          if (personPathId(file.path) && personPathId(file.path) !== personPathId(path))
            throw memoryNotFound();
          await requireWrite(tx, actor, scope, path);
          if (file.version !== op.expectedVersion) throw versionConflict(file.version);
          // Before the name clash: onto an existing root file the refusal is still the one that applies (D-49, D-56).
          assertFinalState(actor, scope, {
            path,
            content: file.content,
            outsideContent: file.outsideContent,
          });
          await lockMemoryScope(tx, scope.row.id);
          if (await findByPath(tx, scope.row.id, path, file.id)) throw pathExists();
          const updated = await changeFile(
            tx,
            actor,
            scope,
            file,
            op.expectedVersion,
            { path },
            "rename",
            "memory.file_renamed",
            { added: 0, removed: 0 },
          );
          return toFile(tx, actor, scope, updated);
        }
        case "delete": {
          if (isRootPath(file.path)) throw rootFile();
          await changeFile(
            tx,
            actor,
            scope,
            file,
            op.expectedVersion,
            { deleted: true },
            "delete",
            "memory.file_deleted",
            { added: 0, removed: countLines(file.content) },
          );
          return null;
        }
        case "restore": {
          const [rev] = await tx
            .select()
            .from(memoryFileRevisions)
            .where(and(eq(memoryFileRevisions.fileId, file.id), eq(memoryFileRevisions.version, op.version)))
            .limit(1);
          if (!rev) throw memoryNotFound("Version not found");
          // Its old path may lie under a folder the actor may not read (a file moved out of `hr/`).
          await requireRead(tx, actor, scope, rev.path);
          if (personPathId(rev.path) && personPathId(rev.path) !== personPathId(file.path))
            throw memoryNotFound();
          if (isRootPath(file.path)) await requireContainedRead(tx, rev.path, file.path);
          assertSize(rev.content);
          const changes = lineChanges(file.content, rev.content);
          if (file.version === op.expectedVersion) assertNoSecret(rev.content, changes.addedLines);
          const updated = await changeFile(
            tx,
            actor,
            scope,
            file,
            op.expectedVersion,
            // 07.26 (D-57): a flagged revision brings the flag back; an unflagged one never clears it.
            { content: rev.content, outsideContent: file.outsideContent || rev.outsideContent },
            "restore",
            "memory.file_restored",
            changes,
          );
          return toFile(tx, actor, scope, updated);
        }
      }
    });
  }

  /**
   * 07.26 (D-17, D-57; UI-SPEC R11): the person's Mark as reviewed. Only a user who may read and write the file clears
   * its outside-content flag (anyone else who cannot read it: 404; an agent or system actor: 403). No version bump (the
   * content did not change; revisions keep their history). Audited (`{scopeId, fileId}`, the person as actor) and
   * announced once per real change; a file already unflagged answers as it is.
   */
  async function markReviewed(tx: Tx, actor: MemoryActor, fileId: string): Promise<MemoryFile> {
    const { file, scope } = await readable(tx, actor, fileId);
    await requireWrite(tx, actor, scope, file.path);
    if (actor.kind !== "user") throw forbidden("Only the person marks imported content as reviewed");
    if (!file.outsideContent) return toFile(tx, actor, scope, file);
    const [updated] = await guarded(() =>
      tx
        .update(memoryFiles)
        .set({ outsideContent: false })
        .where(
          and(
            eq(memoryFiles.id, file.id),
            isNull(memoryFiles.deletedAt),
            eq(memoryFiles.outsideContent, true),
          ),
        )
        .returning(),
    );
    // A concurrent review won: answer the file as it is now.
    if (!updated) return toFile(tx, actor, scope, await loadLiveFile(tx, file.id));
    await core.audit.record(tx, {
      action: "memory.file_reviewed",
      resourceType: "memory_file",
      resourceId: updated.id,
      ...auditActor(actor),
      metadata: { scopeId: scope.row.id, fileId: updated.id },
    });
    await announceChange(tx, scope, updated);
    return toFile(tx, actor, scope, updated);
  }

  /** A retry of ocw_memory_save can land just after the note moved into a topic.
   * Check only the current, unedited pair, while holding the scope lock. */
  async function repeatsSplitNote(
    tx: Tx,
    actor: MemoryActor,
    scope: LoadedScope,
    root: FileRow,
    body: string,
  ) {
    if (
      actor.kind !== "agent" ||
      scope.row.kind !== "personal" ||
      scope.row.agentId !== actor.agentId ||
      scope.row.ownerUserId !== actor.onBehalfOfUserId ||
      root.outsideContent ||
      !isRootPath(root.path)
    )
      return false;
    const [link] = await tx
      .select({ id: memorySpillLinks.topicFileId, version: memorySpillLinks.topicVersion })
      .from(memorySpillLinks)
      .where(
        and(
          eq(memorySpillLinks.scopeId, scope.row.id),
          eq(memorySpillLinks.rootFileId, root.id),
          eq(memorySpillLinks.rootVersion, root.version),
        ),
      );
    if (!link) return false;
    try {
      const { file } = await readable(tx, actor, link.id);
      if (
        file.version !== link.version ||
        file.outsideContent ||
        file.updatedByKind !== "agent" ||
        file.updatedById !== actor.agentId ||
        file.onBehalfOfUserId !== actor.onBehalfOfUserId
      )
        return false;
      return (root.content + file.content).endsWith(`\n${body}`);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) return false;
      throw err;
    }
  }

  /**
   * Appends `text` as new lines at the end of a file, creating it when missing; concurrent appends to one path are
   * serialised by an advisory lock, so both land with sequential versions (agents' `ocw_memory_write`, legacy save).
   */
  async function appendToFile(
    parent: Tx,
    actor: MemoryActor,
    a: { scopeId: string; path: string; text: string; deduplicateSpill?: true },
  ): Promise<{ fileId: string; version: number; repeated?: true }> {
    return withSavepoint(
      parent,
      (tx) =>
        asActor(tx, actor, async () => {
          const path = parsePathOrThrow(a.path);
          const scope = await loadScope(tx, a.scopeId);
          await lockPaths(tx, scope.row.id, path);
          await requireRead(tx, actor, scope);
          await requireWrite(tx, actor, scope, path);
          const body = a.text.endsWith("\n") ? a.text : `${a.text}\n`;
          const existing = await findByPath(tx, scope.row.id, path);
          if (!existing) {
            const created = await createFile(tx, actor, scope, path, body);
            return { fileId: created.id, version: created.version };
          }
          if (a.deduplicateSpill && (await repeatsSplitNote(tx, actor, scope, existing, body))) {
            return { fileId: existing.id, version: existing.version, repeated: true as const };
          }
          const content =
            existing.content === "" || existing.content.endsWith("\n")
              ? existing.content + body
              : `${existing.content}\n${body}`;
          assertSize(content);
          const changes = lineChanges(existing.content, content);
          assertNoSecret(content, changes.addedLines);
          const updated = await changeFile(
            tx,
            actor,
            scope,
            existing,
            existing.version,
            { content },
            "append",
            "memory.file_appended",
            changes,
          );
          return { fileId: updated.id, version: updated.version };
        }),
      () => true,
    );
  }

  async function readFile(
    tx: Tx,
    actor: MemoryActor,
    ref: { fileId: string } | { scopeId: string; path: string },
  ): Promise<MemoryFile> {
    return asActor(tx, actor, async () => {
      if ("fileId" in ref) {
        const { file, scope } = await readable(tx, actor, ref.fileId);
        return toFile(tx, actor, scope, file);
      }
      const path = parsePathOrThrow(ref.path);
      const scope = await loadScope(tx, ref.scopeId);
      await requireRead(tx, actor, scope, path);
      const file = await findByPath(tx, scope.row.id, path);
      if (!file) throw memoryNotFound();
      return toFile(tx, actor, scope, file);
    });
  }

  /** Metadata of the live files the actor may read (no content), optionally under one folder, by path. */
  async function listReadableFiles(
    tx: Tx,
    actor: MemoryActor,
    scopeId: string,
    folder?: string,
  ): Promise<MemoryFileMeta[]> {
    return asActor(tx, actor, async () => {
      const under = folder === undefined ? undefined : parseFolderOrThrow(folder);
      const scope = await loadScope(tx, scopeId);
      await requireRead(tx, actor, scope);
      const rows = await tx
        .select()
        .from(memoryFiles)
        .where(and(eq(memoryFiles.scopeId, scope.row.id), isNull(memoryFiles.deletedAt)));
      const inFolder = under === undefined ? rows : rows.filter((f) => isUnderFolder(f.path, under));
      const visible = await filterReadable(perms, tx, actor, scope.facts, inFolder, (f) => f.path);
      const who = await directory(tx, visible.map(fileWho));
      return visible
        .sort((x, y) => (memoryPathKey(x.path) < memoryPathKey(y.path) ? -1 : 1))
        .map((f) => toMeta(f, who));
    });
  }

  /**
   * The ids of the live files a person may read, in one scope or in every scope they may read (search, MEM-07): ids
   * and paths only (never content), one permission pass for all files, and nothing written (WINDOWS 139, 141). An
   * unreadable or unknown `scopeId` is 404, like every other read.
   */
  async function readableFileIds(tx: Tx, viewerUserId: string, scopeId?: string): Promise<string[]> {
    const actor: MemoryActor = { kind: "user", userId: viewerUserId };
    let scopes: LoadedScope[];
    if (scopeId !== undefined) {
      const scope = await loadScope(tx, scopeId);
      await requireRead(tx, actor, scope);
      scopes = [scope];
    } else {
      scopes = await readableScopes(perms, tx, viewerUserId);
    }
    if (scopes.length === 0) return [];
    const byId = new Map(scopes.map((s) => [s.row.id, s.facts]));
    const rows = await tx
      .select({ id: memoryFiles.id, scopeId: memoryFiles.scopeId, path: memoryFiles.path })
      .from(memoryFiles)
      .where(and(inArray(memoryFiles.scopeId, [...byId.keys()]), isNull(memoryFiles.deletedAt)));
    const viewer = { kind: "user" as const, id: viewerUserId };
    const inScope = rows.flatMap((f) => {
      const facts = byId.get(f.scopeId);
      return facts ? [{ ...f, facts }] : [];
    });
    const visible = await perms.filterFor(
      tx,
      { kind: "user", userId: viewerUserId },
      inScope,
      "memory.read",
      (f) => memoryResource(f.facts, f.path, viewer),
    );
    const files = await filterPersonPaths(perms, tx, actor, visible, (f) => f.path);
    return files.map((f) => f.id);
  }

  /** History, newest first; a revision whose path the actor may not read (an old folder) is left out. */
  async function listRevisions(tx: Tx, actor: MemoryActor, fileId: string): Promise<MemoryRevisionMeta[]> {
    return asActor(tx, actor, async () => {
      const { file, scope } = await readable(tx, actor, fileId);
      const rows = await tx
        .select()
        .from(memoryFileRevisions)
        .where(eq(memoryFileRevisions.fileId, file.id))
        .orderBy(desc(memoryFileRevisions.version));
      const visible = await filterReadable(perms, tx, actor, scope.facts, rows, (r) => r.path);
      const who = await directory(tx, visible.map(revisionWho));
      const approvers = await approversOf(tx, visible);
      return visible.map((r) => toRevisionMeta(r, who, approvers));
    });
  }

  async function readRevision(
    tx: Tx,
    actor: MemoryActor,
    fileId: string,
    version: number,
  ): Promise<MemoryRevision> {
    return asActor(tx, actor, async () => {
      const { file, scope } = await readable(tx, actor, fileId);
      const [rev] = await tx
        .select()
        .from(memoryFileRevisions)
        .where(and(eq(memoryFileRevisions.fileId, file.id), eq(memoryFileRevisions.version, version)))
        .limit(1);
      if (!rev) throw memoryNotFound("Version not found");
      await requireRead(tx, actor, scope, rev.path);
      const who = await directory(tx, [revisionWho(rev)]);
      return { ...toRevisionMeta(rev, who, await approversOf(tx, [rev])), content: rev.content };
    });
  }

  /**
   * "Forget": the owner of private memory (a personal scope, a personal bot's notebook) deletes every file, revision and
   * proposal of it; the scope keeps its id with a fresh `MEMORY.md`. Audited with counts only. Shared scopes: 403.
   */
  async function forgetScope(
    tx: Tx,
    actor: MemoryActor,
    scopeId: string,
  ): Promise<{ files: number; revisions: number }> {
    return asActor(tx, actor, async () => {
      const scope = await loadScope(tx, scopeId);
      await requireRead(tx, actor, scope);
      const owner = personalOwnerOf(scope.facts);
      if (actor.kind !== "user" || owner === null || owner !== actor.userId) {
        throw forbidden("Only the owner can forget private memory", "memory_forget_owner_only");
      }
      if (scope.row.agentId) await core.growthGuard?.forget(tx, scope.row.agentId);
      await lockPaths(tx, scopeId);
      const count = async (table: "memory_files" | "memory_file_revisions" | "memory_proposals") => {
        const res = await tx.execute(
          sql`select count(*)::int as n from ${sql.identifier("app")}.${sql.identifier(table)} where scope_id = ${scope.row.id}`,
        );
        return Number((res.rows[0] as { n: number }).n);
      };
      const files = await count("memory_files");
      const revisions = await count("memory_file_revisions");
      const proposals = await count("memory_proposals");
      // Their pending approvals close as failed `scope_gone` once the proposals are gone (cards updated live).
      const pending = (
        await tx
          .select({ id: approvalRequests.id })
          .from(approvalRequests)
          .innerJoin(memoryProposals, eq(memoryProposals.id, approvalRequests.resourceId))
          .where(
            and(
              eq(approvalRequests.resourceType, "memory_proposal"),
              eq(memoryProposals.scopeId, scope.row.id),
              eq(approvalRequests.status, "pending"),
            ),
          )
      ).map((r) => r.id);
      await tx.delete(memoryProposals).where(eq(memoryProposals.scopeId, scope.row.id));
      await d.approvals.closeGone(tx, { ids: pending });
      await tx.delete(memoryFiles).where(eq(memoryFiles.scopeId, scope.row.id));
      const rootId = await createRootFile(tx, scope.row);
      await core.audit.record(tx, {
        action: "memory.scope_forgotten",
        resourceType: "memory_scope",
        resourceId: scope.row.id,
        ...auditActor(actor),
        metadata: { scopeId: scope.row.id, scopeKind: scope.row.kind, files, revisions, proposals },
      });
      const ev: MemoryChangedEvent = { scopeId: scope.row.id, fileId: rootId, version: 1 };
      await core.realtime.appendEvent(tx, `user:${owner}`, EventTypes.memoryChanged, ev);
      return { files, revisions };
    });
  }

  return {
    writeFile,
    appendToFile,
    changeTopics,
    readFile,
    listReadableFiles,
    readableFileIds,
    listRevisions,
    readRevision,
    forgetScope,
  };
}
