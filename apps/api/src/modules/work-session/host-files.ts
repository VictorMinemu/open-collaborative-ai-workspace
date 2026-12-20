import { hkdfSync } from "node:crypto";
import {
  canonicalJson,
  WORK_SESSION_GRAINS as G,
  SESSION_FILE_LOOKUP_LIMITS as limits,
  PromptHostFileRefs,
  SessionFileSelection,
  type SessionFilesQueryFrame,
  type WorkPrompt,
  type WorkSessionEditorRequest,
  type WorkSessionFileAccess,
  WorkSessionFileLookupRequest,
  type WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { type TenantCtx, type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { decodeKey } from "../../config/env";
import type { Core } from "../../core";
import { open, seal } from "../../lib/crypto";
import { type DeviceHub, issueSessionEditorIntent } from "../device";
import type { PermissionService } from "../organization";
import { sessionAdmission } from "./admission";
import { sessionFactsForUsers } from "./facts";
import { decideWorkSessionFileAccess } from "./file-authority";
import { isProjectArchived } from "./projects";
import { referenceIdentity } from "./prompt-identity";
import type { SessionRow } from "./service";
import { audienceTarget, projectAccessDenial, readers } from "./visibility";

type Deps = { core: Core; perms: PermissionService; hub: DeviceHub };
type Target = NonNullable<Awaited<ReturnType<DeviceHub["sessionFileTarget"]>>>;
type LookupDeps = Pick<Deps, "perms" | "hub"> & {
  core: Pick<Core, "db" | "audit"> & Partial<Pick<Core, "env">>;
};
type Options = { signal?: AbortSignal; requirePrompt?: boolean; proof?: string };
type Expected = Pick<
  Extract<WorkSessionFileLookupRequest, { kind: "validate" }>,
  "checkoutGeneration" | "handle"
>;

/** The live decision and the signed projection are independent requirements. */
async function binding(tx: Tx, { perms, hub }: LookupDeps, sessionId: string) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const source = await decideWorkSessionFileAccess(tx, { kind: "user", userId }, G.FILES_VIEW, sessionId, {
    kind: "checkout",
    perms,
  });
  if (!source) return null;
  const target = await hub.sessionFileTarget(tx, perms, source);
  return target ? { target, promptFileRefs: source.canPrompt && target.promptFileRefs } : null;
}

export async function hostFileAccess(
  tx: Tx,
  deps: Deps,
  sessionId: string,
): Promise<WorkSessionFileAccess | undefined> {
  const current = await binding(tx, deps, sessionId);
  if (!current) return;
  return {
    checkoutGeneration: current.target.checkoutGeneration,
    sessionFiles: true,
    promptFileRefs: current.promptFileRefs,
  };
}

/** A selection travels with its reader. The API never stores an inventory or a path.
 * Opening the envelope restores the exact device observation, never the right to use it. */
function selections(core: Pick<Core, "env">, target: Target) {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Invalid file selection configuration");
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.work-session-file.v1", 32));
  const scope = JSON.stringify([
    target.organizationId,
    target.requesterId,
    target.sessionId,
    target.projectId,
    target.deviceId,
    target.checkoutGeneration,
    target.proof.c,
    target.proof.g,
    target.proof.h,
  ]);
  return {
    issue(value: SessionFileSelection) {
      const { iv, tag, ciphertext } = seal(key, JSON.stringify(value), scope);
      return Buffer.concat([iv, tag, ciphertext].map((part) => Buffer.from(part, "base64"))).toString(
        "base64url",
      );
    },
    read(handle: string) {
      try {
        const bytes = Buffer.from(handle, "base64url");
        if (bytes.toString("base64url") !== handle) return null;
        const plaintext = open(
          key,
          {
            iv: bytes.subarray(0, 12).toString("base64"),
            tag: bytes.subarray(12, 28).toString("base64"),
            ciphertext: bytes.subarray(28).toString("base64"),
          },
          scope,
        );
        const file = SessionFileSelection.parse(JSON.parse(plaintext));
        return Date.parse(file.expiresAt) > Date.now() ? file : null;
      } catch {
        return null;
      }
    },
  };
}

async function record(
  tx: Tx,
  core: Pick<Core, "audit">,
  sessionId: string,
  deviceId: string | undefined,
  success: boolean,
) {
  const known =
    deviceId ??
    (
      await tx.select({ id: workSessions.deviceId }).from(workSessions).where(eq(workSessions.id, sessionId))
    )[0]?.id;
  await core.audit.record(tx, {
    action: "work_session.files_lookup",
    resourceType: "work_session",
    resourceId: sessionId,
    sessionId,
    deviceId: known ?? null,
    result: success ? "success" : "denied",
  });
}

/** Never wait for a host inside a transaction. Both passes use fresh resolver facts.
 * Keep the local timeout inclusive of the initial read and the final decision. */
type Stored = { kind: "stored"; checkoutGeneration: string; selection: SessionFileSelection };
async function checkedLookup(
  deps: LookupDeps,
  actor: TenantCtx,
  sessionId: string,
  request: WorkSessionFileLookupRequest | Stored,
  options: Options,
) {
  const { core, hub, perms } = deps;
  const deadline = Date.now() + limits.deadlineMs;
  const live = () => !options.signal?.aborted && deadline > Date.now();
  const initial = await core.db.withTenant(actor, async (tx) => {
    const bound = await binding(tx, deps, sessionId);
    if (
      bound &&
      bound.target.checkoutGeneration === request.checkoutGeneration &&
      (!options.proof || options.proof === bound.target.proof.h) &&
      (!options.requirePrompt || bound.promptFileRefs) &&
      live()
    ) {
      let query: SessionFilesQueryFrame["query"] | undefined;
      if (request.kind === "search") query = { kind: "search", prefix: request.prefix };
      else {
        const selection =
          request.kind === "stored"
            ? request.selection
            : core.env
              ? selections({ env: core.env }, bound.target).read(request.handle)
              : null;
        if (selection && Date.parse(selection.expiresAt) > Date.now())
          query = { kind: "validate", selection };
      }
      if (query) return { target: bound.target, query };
    }
    await record(tx, core, sessionId, bound?.target.deviceId, false);
    return null;
  });
  if (!initial) return null;
  const answer = await hub.lookupSessionFiles(perms, initial.target, initial.query, {
    signal: options.signal,
    timeoutMs: deadline - Date.now(),
  });
  return core.db.withTenant(actor, async (tx) => {
    const current = answer?.ok && live() ? await binding(tx, deps, sessionId) : null;
    const target = current?.target;
    const accepted =
      answer?.ok &&
      current &&
      target &&
      target.proof.h === initial.target.proof.h &&
      target.checkoutGeneration === request.checkoutGeneration &&
      (!options.requirePrompt || current.promptFileRefs) &&
      live() &&
      answer.files.every((file) => Date.parse(file.expiresAt) > Date.now());
    await record(tx, core, sessionId, initial.target.deviceId, !!accepted);
    return accepted ? { target, files: answer.files, truncated: answer.truncated } : null;
  });
}

/** The sole exact validator for a selection, including later references and local editor actions.
 * Call outside the ordered device handler and outside any transaction. */
export async function resolveHostFileSelection(
  deps: LookupDeps,
  actor: TenantCtx,
  sessionId: string,
  expected: Expected | Stored,
  options: Options = {},
) {
  if (
    "selection" in expected &&
    (expected.kind !== "stored" ||
      !options.requirePrompt ||
      !options.proof ||
      !SessionFileSelection.safeParse(expected.selection).success)
  )
    return null;
  const request =
    "selection" in expected
      ? expected
      : WorkSessionFileLookupRequest.safeParse({ ...expected, kind: "validate" }).data;
  if (!request || request.kind === "search") return null;
  const checked = await checkedLookup(deps, actor, sessionId, request, options);
  const selection = checked?.files[0];
  return checked && selection && Date.parse(selection.expiresAt) > Date.now() && !options.signal?.aborted
    ? { target: checked.target, selection }
    : null;
}

/** A current exact lookup is necessary for both editor purposes. Only the signed
 * host can independently claim this intent, and neither step launches anything. */
export async function requestSessionEditor(
  deps: Deps,
  actor: TenantCtx,
  sessionId: string,
  request: WorkSessionEditorRequest,
  signal: AbortSignal,
) {
  const { checkoutGeneration, handle } = request;
  const resolved = await resolveHostFileSelection(
    deps,
    actor,
    sessionId,
    { checkoutGeneration, handle },
    { signal },
  );
  if (!resolved || signal.aborted) return null;
  return issueSessionEditorIntent(deps, actor, request, resolved, signal);
}

export async function lookupHostFiles(
  deps: Deps,
  actor: TenantCtx,
  sessionId: string,
  request: WorkSessionFileLookupRequest,
  signal: AbortSignal,
): Promise<WorkSessionFileLookupResult | null> {
  if (request.kind === "validate") {
    const resolved = await resolveHostFileSelection(deps, actor, sessionId, request, { signal });
    if (!resolved) return null;
    const { path, expiresAt } = resolved.selection;
    return { files: [{ path, handle: request.handle, expiresAt }], truncated: false };
  }
  const checked = await checkedLookup(deps, actor, sessionId, request, { signal });
  if (!checked || signal.aborted) return null;
  const handles = selections(deps.core, checked.target);
  const files: WorkSessionFileLookupResult["files"] = [];
  let bytes = Buffer.byteLength(JSON.stringify({ files, truncated: false }));
  for (const file of checked.files) {
    if (Date.parse(file.expiresAt) <= Date.now()) return null;
    const projected = { path: file.path, expiresAt: file.expiresAt, handle: handles.issue(file) };
    bytes += Buffer.byteLength(JSON.stringify(projected)) + (files.length ? 1 : 0);
    if (bytes > limits.maxBytes) break;
    files.push(projected);
  }
  return { files, truncated: checked.truncated || files.length < checked.files.length };
}

type StoredPrompt = typeof workPrompts.$inferSelect;

/** A session reader can receive the runtime output. Require file access for the whole current audience. */
export async function referenceSnapshot(
  tx: Tx,
  deps: Pick<Deps, "hub" | "perms">,
  s: SessionRow,
  p: StoredPrompt,
) {
  const { hub, perms } = deps;
  const refs = p.hostFileRefs;
  if (
    !refs ||
    p.authorAgentId ||
    s.startedByAgentId ||
    s.folderPreparationId ||
    s.checkoutConflict ||
    p.workSessionId !== s.id ||
    p.organizationId !== s.organizationId ||
    p.executionDeviceId !== s.deviceId ||
    !["running", "idle", "waiting_approval"].includes(s.status) ||
    !PromptHostFileRefs.safeParse(refs.files).success ||
    refs.files.some((f) => Date.parse(f.expiresAt) <= Date.now())
  )
    return null;
  const target = await hub.sessionFileBinding(tx, perms, {
    deviceId: s.deviceId,
    projectId: s.projectId,
    sessionId: s.id,
  });
  if (!target?.promptFileRefs || target.checkoutGeneration !== refs.checkoutGeneration) return null;
  const project = await audienceTarget(tx, s.projectId);
  if (
    !project ||
    project.scratch ||
    project.removed ||
    project.device.id !== s.deviceId ||
    project.device.status !== "online" ||
    (project.unit && (await isProjectArchived(tx, project.unit.id))) ||
    (await sessionAdmission(tx, perms, s)) !== "allowed"
  )
    return null;
  const audience = [...new Set((await readers(tx, perms, s)).map((r) => r.userId))].sort();
  if (!audience.includes(p.authorUserId)) return null;
  const facts = await sessionFactsForUsers(tx, s, audience);
  const allowed = await perms.usersAllowed(tx, {
    permission: G.FILES_VIEW,
    candidates: audience,
    resourceFor: (id) => facts.get(id)!,
  });
  if (allowed.length !== audience.length) return null;
  if (project.unit)
    for (const id of audience) if (await projectAccessDenial(tx, perms, id, project.unit)) return null;
  const [current] = await tx
    .select({ revision: workSessions.queueRevision })
    .from(workSessions)
    .where(eq(workSessions.id, s.id));
  if (!current) return null;
  return {
    identity: referenceIdentity(p, audience),
    revision: current.revision,
    promptId: p.id,
    version: p.version,
    sessionId: s.id,
    projectId: s.projectId,
    actor: { organizationId: s.organizationId, userId: p.authorUserId },
    connectionId: target.proof.c,
    keyGeneration: target.proof.g,
    proof: target.proof.h,
    checkoutGeneration: refs.checkoutGeneration,
    hostFileRefs: refs.files,
  };
}
export type ReferenceSnapshot = NonNullable<Awaited<ReturnType<typeof referenceSnapshot>>>;

/** Revalidate the original ordered set. The client cannot submit the stored variant. */
export async function validateReferences(
  deps: LookupDeps,
  snapshot: Pick<
    ReferenceSnapshot,
    "actor" | "sessionId" | "checkoutGeneration" | "hostFileRefs" | "proof" | "connectionId" | "keyGeneration"
  >,
  cancel?: AbortSignal,
) {
  const { actor, sessionId, checkoutGeneration, hostFileRefs, proof } = snapshot;
  const timeout = AbortSignal.timeout(limits.deadlineMs);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  for (const selection of hostFileRefs) {
    const result = await resolveHostFileSelection(
      deps,
      actor,
      sessionId,
      { kind: "stored", checkoutGeneration, selection },
      { requirePrompt: true, proof, signal },
    );
    if (
      !result ||
      result.target.proof.c !== snapshot.connectionId ||
      result.target.proof.g !== snapshot.keyGeneration
    )
      return false;
  }
  return !signal.aborted && hostFileRefs.every((file) => Date.parse(file.expiresAt) > Date.now());
}

type OwnSelection = { version: number; proof: string; refs: NonNullable<StoredPrompt["hostFileRefs"]> };

/** A stale or slow host hides the entire set for that prompt. Limit the whole
 * request, not the number of selected rows visible to another participant. */
export async function resolveOwnSelections(
  deps: Deps,
  actor: TenantCtx,
  sessionId: string,
  signal: AbortSignal,
  promptId?: string,
) {
  const result = new Map<string, OwnSelection>();
  const { userId, organizationId } = actor;
  if (!userId) return result;
  const candidates = await deps.core.db.withTenant(actor, async (tx) => {
    const rows = await tx
      .select({ id: workPrompts.id, version: workPrompts.version, refs: workPrompts.hostFileRefs })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.organizationId, organizationId),
          eq(workPrompts.workSessionId, sessionId),
          eq(workPrompts.authorUserId, userId),
          eq(workPrompts.status, "queued"),
          isNull(workPrompts.authorAgentId),
          isNotNull(workPrompts.hostFileRefs),
          promptId ? eq(workPrompts.id, promptId) : undefined,
        ),
      )
      .orderBy(asc(workPrompts.position));
    if (!rows.length) return;
    const live = await binding(tx, deps, sessionId);
    return live?.promptFileRefs ? { rows, target: live.target } : undefined;
  });
  if (!candidates) return result;
  const { rows, target } = candidates;
  const proof = target.proof.h;
  for (const { id, version, refs } of rows) {
    if (signal.aborted) break;
    if (
      !refs ||
      refs.checkoutGeneration !== target.checkoutGeneration ||
      !PromptHostFileRefs.safeParse(refs.files).success
    )
      continue;
    const accepted = await validateReferences(
      deps,
      {
        actor: { userId, organizationId },
        sessionId,
        checkoutGeneration: refs.checkoutGeneration,
        hostFileRefs: refs.files,
        proof,
        connectionId: target.proof.c,
        keyGeneration: target.proof.g,
      },
      signal,
    );
    if (accepted) result.set(id, { version, proof, refs });
  }
  return result;
}

/** Use a second, live source decision after the wait and compare every identity and version.
 * No handle, file identity, count or connection proof crosses the detail boundary. */
export async function currentOwnSelections(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  checked: ReadonlyMap<string, OwnSelection>,
) {
  const current = new Map<string, NonNullable<WorkPrompt["hostFileRefs"]>>();
  const { userId, organizationId } = tenantOf(tx);
  if (!checked.size || !userId) return current;
  const bindingNow = await binding(tx, deps, sessionId);
  if (!bindingNow?.promptFileRefs) return current;
  const { target } = bindingNow;
  const rows = await tx
    .select({ id: workPrompts.id, version: workPrompts.version, refs: workPrompts.hostFileRefs })
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, organizationId),
        eq(workPrompts.workSessionId, sessionId),
        eq(workPrompts.authorUserId, userId),
        eq(workPrompts.status, "queued"),
        isNull(workPrompts.authorAgentId),
        inArray(workPrompts.id, [...checked.keys()]),
      ),
    );
  for (const { id, version, refs } of rows) {
    const entry = checked.get(id);
    if (
      !refs ||
      !entry ||
      entry.version !== version ||
      target.proof.h !== entry.proof ||
      refs.checkoutGeneration !== target.checkoutGeneration ||
      canonicalJson(entry.refs) !== canonicalJson(refs) ||
      refs.files.some((file) => Date.parse(file.expiresAt) <= Date.now())
    )
      continue;
    current.set(id, {
      checkoutGeneration: refs.checkoutGeneration,
      files: refs.files.map(({ path, expiresAt }) => ({ path, expiresAt })),
    });
  }
  return current;
}
