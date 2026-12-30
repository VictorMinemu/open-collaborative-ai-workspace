import {
  type AuthzDenial,
  DEFAULT_CLONE_HOSTS,
  EventTypes,
  folderSlug,
  ProjectCreateErrorCode,
  ProjectCreatePayload,
  type ProjectCreateResultFrame,
  projectNameAnnounceable,
  ScratchConvertPayload,
  scratchLocalId,
  WORK_PROJECT_GAPS_MAX,
  type WorkProjectCreatedEvent,
  WorkProjectCreation,
  WorkProjectCreationError,
  type WorkProjectCreationGap,
  WorkProjectCreationRequest,
  type WorkProjectCreationTarget,
  WorkProjectCreationTargets,
} from "@ocw/contracts";
import {
  deviceCommands,
  devices,
  orgMembers,
  orgUnits,
  projects,
  type Tx,
  tenantOf,
  unitMemberships,
  withSavepoint,
  workProjectCreations,
  workProjectRepos,
  workSessions,
  workZonePolicies,
} from "@ocw/db";
import { and, count, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import {
  type DeviceCommandRow,
  type DeviceHub,
  type DeviceRef,
  deviceFacts,
  loadDeviceAccess,
  sanitizeAnnouncements,
  type VerifiedDeviceSocket,
  withDeviceSocket,
} from "../device";
import {
  AuthzDeniedError,
  createUnit,
  orgResource,
  orgTopic,
  type PermissionService,
  unitResource,
} from "../organization";
import { type CloneLookup, defaultCloneLookup, validateCloneUrl } from "./clone-url";
import { loadWorkZonePolicy } from "./policy";
import { updateWorkProjectCard } from "./project-card";
import { resetThreadAfterMove } from "./scratch";
import { type WorkSessionService, wsTopic } from "./service";
import type { WorkSessionActor } from "./start";

/**
 * Phase 07.22-07 (D-04, D-07, D-08, D-16, D-21; WZE-01): creating a team project together with its first folder.
 *
 * Members, approved personal agent proposals and scratch conversions all pass the same checks in
 * `createWorkProject`. It reserves a pending name in `work_project_creations` and enqueues `project.create`
 * or `scratch.convert`. Only a successful device result can create the team project and start the optional
 * first session. A failure on the device leaves no orphaned unit.
 *
 * The device decides where the folder goes (its managed root, a stable team folder, the slug; principle 7): the API
 * stores and audits only ids, the slug and the device's root-relative folder, never an absolute path or a URL.
 *
 * 07.22-12 completes it (D-01, D-06, D-16, D-18, D-21; WZE-01, WZE-04): a copy from Git passes the organization's allowed
 * sites and the shared egress rules on every resolved address and keeps only its host; a member has at most
 * `MAX_PENDING_CREATIONS` creations waiting; every creation carries a `work_project.creation_expire` job at its expiry, so
 * one the device never answers ends `expired` and its command is never delivered later; on success the parent's leads
 * (or the nearest ancestor's) are told on their own `user:` stream. Every failure is terminal and leaves no team project.
 */

/** Why a creation was refused at request time. Every one is returned before the first write. */
export type WorkProjectCreationCode =
  | "not_allowed"
  | "parent_invalid"
  | "unit_not_found"
  | "name_taken"
  | "device_not_found"
  | "device_not_usable"
  | "device_offline"
  | "device_not_accepting"
  | "clone_unsupported"
  | "clone_url_invalid"
  | "clone_host_not_allowed"
  | "clone_address_refused"
  | "too_many_pending"
  | "folder_unsupported";

export type CreateWorkProjectResult =
  | { ok: true; creation: WorkProjectCreation }
  | {
      ok: false;
      code: WorkProjectCreationCode;
      message: string;
      /** The resolver's denial when the resolver refused (`work_project.create`, `device.use`). */
      denial?: AuthzDenial;
    };

export interface WorkProjectCreationDeps {
  core: Pick<Core, "audit" | "jobs">;
  perms: PermissionService;
  hub: Pick<DeviceHub, "enqueue">;
  /** How a clone's host is resolved (D-18): `dns.promises.lookup` unless the module was built with another. */
  cloneLookup?: CloneLookup;
}

/** How long a device has to create an empty folder; the creation expires 30 s after it (Pitfall 1). */
export const EMPTY_CREATE_DEADLINE_MS = 60_000;
/** How long a device has to copy a repository (D-06): the device kills git past it. */
export const CLONE_CREATE_DEADLINE_MS = 10 * 60_000;
const EXPIRY_GRACE_MS = 30_000;
/** T-07.22-12-05: how many creations one member may have waiting for a device at once. */
export const MAX_PENDING_CREATIONS = 3;

const PARENT_INVALID = "Projects are created inside a team or a department";
const UNIT_NOT_FOUND = "Unit not found";
const DEVICE_NOT_FOUND = "Device not found";
const DEVICE_NOT_USABLE = "This device is not shared with you. Ask its owner to share it.";
const NOT_YOUR_COMPUTER = "Projects are created on a server or on your own computer";
const NOT_YOUR_DEVICE = "Personal projects are created on your own computers and servers";
const NOT_YOUR_FOLDER = "Only folders on your own computers and servers can be chosen";
/** ADR-0106: the folder name a personal project's folder is grouped under on the device (`<root>/personal/<slug>`). */
export const PERSONAL_FOLDER_NAME = "Personal";

/** The Postgres constraint behind a driver or Drizzle error. */
function constraintOf(err: unknown): string | undefined {
  const e = err as { constraint?: string; cause?: { constraint?: string } };
  return e?.cause?.constraint ?? e?.constraint;
}

type CreationRow = typeof workProjectCreations.$inferSelect;

/** A creation as its requester reads it (never the clone URL: the host only). */
export function toCreation(row: CreationRow): WorkProjectCreation {
  const error =
    row.errorCode === null ? null : (WorkProjectCreationError.safeParse(row.errorCode).data ?? "invalid");
  const done = row.state === "done";
  return {
    id: row.id,
    state: row.state,
    phase: row.state === "pending" ? (row.source === "clone" ? "cloning" : "creating") : row.state,
    name: row.name,
    parentId: row.parentUnitId,
    deviceId: row.deviceId,
    sourceKind: row.source,
    cloneHost: row.cloneHost,
    error: row.state === "failed" ? error : null,
    unitId: done ? row.unitId : null,
    folderId: done ? row.projectId : null,
    folder: done ? row.folder : null,
    suffixed: done && row.suffixed,
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
  };
}

// ---------------------------------------------------------------- the one creation path

export async function checkWorkProject(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: WorkProjectCreationRequest,
): Promise<
  | Exclude<CreateWorkProjectResult, { ok: true }>
  | {
      ok: true;
      name: string;
      /** Null for a personal project (ADR-0106). */
      parent: { id: string; name: string } | null;
      d: DeviceRow;
      clone: { url: string; host: string; allowedHosts: string[] } | null;
    }
> {
  const { perms } = deps;
  // The transaction is the actor's own: RLS (the requester-only creations) and every audit row use its context.
  const ctx = tenantOf(tx);
  if (ctx.organizationId !== actor.organizationId || ctx.userId !== actor.userId) {
    throw new Error("createWorkProject must run in the actor's tenant transaction");
  }
  const principal = { kind: "user" as const, userId: actor.userId };
  const name = input.name.trim();
  if (input.parentId === null)
    return checkPersonalProject(tx, deps, actor, { ...input, parentId: null }, name);

  // 1 The parent: a team or a department of this organization (D-13); unknown ids answer the same.
  const [parent] = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind, path: orgUnits.path })
    .from(orgUnits)
    .where(eq(orgUnits.id, input.parentId))
    .limit(1);
  // Unknown and another organization's units answer the same 404 (RLS hides them), as `POST /work-projects` does.
  if (!parent) return { ok: false, code: "unit_not_found", message: UNIT_NOT_FOUND };
  if (parent.kind === "project") return { ok: false, code: "parent_invalid", message: PARENT_INVALID };
  // 2 D-01, D-16: a direct member of the parent, a lead on its path, or an admin (module deny and rules included).
  const allowed = await perms.decide(tx, principal, "work_project.create", unitResource(parent));
  if (!allowed.allowed) {
    const denial = allowed.denial ?? {
      permission: "work_project.create" as const,
      layer: "role" as const,
      reason: "missing_permission" as const,
    };
    return { ok: false, code: "not_allowed", message: new AuthzDeniedError(denial).message, denial };
  }
  // 3, 4 The device (usable, a server or the actor's own computer, online, accepting) and a copy's URL (D-06, D-18).
  const device = await usableCreationDevice(tx, deps, actor, input);
  if (!device.ok) return device;
  const { d, clone } = device;
  // 5 The name is free under the parent: no project or unit of that name (case-insensitive).
  const [sibling] = await tx
    .select({ id: orgUnits.id })
    .from(orgUnits)
    .where(and(eq(orgUnits.parentId, parent.id), sql`lower(${orgUnits.name}) = lower(${name})`))
    .limit(1);
  if (sibling) return nameTaken(name);
  // 6 T-07.22-12-05: at most MAX_PENDING_CREATIONS live creations per member.
  const pending = await tooManyPending(tx, actor);
  if (pending) return pending;

  return { ok: true, name, parent, d, clone };
}

/**
 * ADR-0106: a personal project. Starting Work Zone sessions (`work_session.create`) and the use of the device, which must be
 * the requester's OWN (desktop or server, never another member's, even shared), online and creating projects. The device
 * suffixes the folder on a collision, so no name check: personal projects have no team namespace.
 */
async function checkPersonalProject(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: WorkProjectCreationRequest & { parentId: null },
  name: string,
): ReturnType<typeof checkWorkProject> {
  const { perms } = deps;
  const principal = { kind: "user" as const, userId: actor.userId };
  const allowed = await perms.decide(tx, principal, "work_session.create", orgResource());
  if (!allowed.allowed) {
    const denial = allowed.denial ?? {
      permission: "work_session.create" as const,
      layer: "role" as const,
      reason: "missing_permission" as const,
    };
    return { ok: false, code: "not_allowed", message: new AuthzDeniedError(denial).message, denial };
  }
  const device = await usableCreationDevice(tx, deps, actor, input);
  if (!device.ok) return device;
  const { d, clone } = device;
  if (d.ownerUserId !== actor.userId || (d.hostKind !== "service" && d.hostKind !== "desktop")) {
    return { ok: false, code: "device_not_usable", message: NOT_YOUR_DEVICE };
  }
  const pending = await tooManyPending(tx, actor);
  if (pending) return pending;
  return { ok: true, name, parent: null, d, clone };
}

/** Steps 3 and 4 of a creation: the device (found, usable, online, accepting) and a copy's URL. */
async function usableCreationDevice(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: WorkProjectCreationRequest,
): Promise<
  | Exclude<CreateWorkProjectResult, { ok: true }>
  | { ok: true; d: DeviceRow; clone: { url: string; host: string; allowedHosts: string[] } | null }
> {
  const { perms } = deps;
  const principal = { kind: "user" as const, userId: actor.userId };
  const [d] = await tx
    .select()
    .from(devices)
    .where(and(eq(devices.id, input.deviceId), isNull(devices.revokedAt)))
    .limit(1);
  if (!d) return { ok: false, code: "device_not_found", message: DEVICE_NOT_FOUND };
  const access = await loadDeviceAccess(tx, actor.userId);
  const use = await perms.decide(tx, principal, "device.use", deviceFacts(d, actor.userId, access));
  if (!use.allowed) {
    const denial = use.denial ?? {
      permission: "device.use" as const,
      layer: "role" as const,
      reason: "missing_permission" as const,
    };
    return { ok: false, code: "device_not_usable", message: DEVICE_NOT_USABLE, denial };
  }
  if (!isCreationHost(d, actor.userId)) {
    return { ok: false, code: "device_not_usable", message: NOT_YOUR_COMPUTER };
  }
  if (d.status !== "online") {
    return { ok: false, code: "device_offline", message: `${d.name} is offline` };
  }
  if (!acceptsCreation(d)) {
    return {
      ok: false,
      code: "device_not_accepting",
      message: `${d.name} does not create projects. Ask its owner to set up its projects folder.`,
    };
  }
  if (input.source.kind === "folder") {
    // ADR-0128: only the device's owner chooses one of its folders, for a personal or a team project.
    if (d.ownerUserId !== actor.userId)
      return { ok: false, code: "device_not_usable", message: NOT_YOUR_FOLDER };
    if (!d.projectFoldersSupported)
      return {
        ok: false,
        code: "folder_unsupported",
        message: `${d.name} needs an update to use a folder that already exists there.`,
      };
  }
  let clone: { url: string; host: string; allowedHosts: string[] } | null = null;
  if (input.source.kind === "clone") {
    if (!d.projectCloneSupported) {
      return {
        ok: false,
        code: "clone_unsupported",
        message: `${d.name} cannot copy projects from Git. Choose another device or start empty.`,
      };
    }
    const { allowedCloneHosts } = await loadWorkZonePolicy(tx);
    const allowedHosts = allowedCloneHosts ?? [...DEFAULT_CLONE_HOSTS];
    const checked = await validateCloneUrl(
      input.source.url,
      allowedHosts,
      deps.cloneLookup ?? defaultCloneLookup,
    );
    if (!checked.ok) return { ok: false, code: checked.code, message: CLONE_REFUSED[checked.code] };
    clone = { url: input.source.url, host: checked.host, allowedHosts };
  }
  return { ok: true, d, clone };
}

/** T-07.22-12-05: at most MAX_PENDING_CREATIONS live creations per member (their own rows: the requester-only policy). */
async function tooManyPending(
  tx: Tx,
  actor: WorkSessionActor,
): Promise<Exclude<CreateWorkProjectResult, { ok: true }> | null> {
  const [waiting] = await tx
    .select({ n: count() })
    .from(workProjectCreations)
    .where(
      and(
        eq(workProjectCreations.requestedBy, actor.userId),
        eq(workProjectCreations.state, "pending"),
        gt(workProjectCreations.expiresAt, sql`now()`),
      ),
    );
  if ((waiting?.n ?? 0) < MAX_PENDING_CREATIONS) return null;
  return {
    ok: false,
    code: "too_many_pending",
    message: `You already have ${MAX_PENDING_CREATIONS} projects being created. Wait for one to finish.`,
  };
}

export async function createWorkProject(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: WorkProjectCreationRequest,
  scratch?: { sessionId: string; projectId: string; git: boolean },
): Promise<CreateWorkProjectResult> {
  const { core, hub } = deps;
  const checked = await checkWorkProject(tx, deps, actor, input);
  if (!checked.ok) return checked;
  const { parent, name, d, clone } = checked;
  // A temporary folder becomes a team project only (its conversion path checks a team parent).
  if (scratch && !parent) return { ok: false, code: "parent_invalid", message: PARENT_INVALID };
  // ADR-0106: a personal project's folder sits in the device's stable "Personal" folder, keyed by the requester.
  const folderGroup = parent ?? { id: actor.userId, name: PERSONAL_FOLDER_NAME };
  // ---- no refusal past this line but the reservation itself.
  const deadlineMs = clone ? CLONE_CREATE_DEADLINE_MS : EMPTY_CREATE_DEADLINE_MS;
  const slug = folderSlug(name);
  let row: CreationRow;
  try {
    // A savepoint: another member's pending creation of the same name (invisible to this one under the requester-only
    // policy) is caught by the reservation index without aborting the caller's transaction.
    row = await withSavepoint(
      tx,
      async (sp) => {
        const [inserted] = await sp
          .insert(workProjectCreations)
          .values({
            organizationId: actor.organizationId,
            requestedBy: actor.userId,
            scratchSessionId: scratch?.sessionId ?? null,
            parentUnitId: parent?.id ?? null,
            deviceId: d.id,
            name,
            slug,
            source: input.source.kind,
            // D-08: the host only, never the URL or its path.
            cloneHost: clone?.host ?? null,
            expiresAt: sql`now() + make_interval(secs => ${(deadlineMs + EXPIRY_GRACE_MS) / 1000})`,
          })
          .returning();
        if (!inserted) throw new Error("creation insert returned no row");
        return inserted;
      },
      () => true,
    );
  } catch (err) {
    if (constraintOf(err) === "work_project_creations_pending_name_uq") return nameTaken(name);
    throw err;
  }
  const payload = ProjectCreatePayload.parse({
    unitId: folderGroup.id,
    teamName: folderGroup.name,
    name,
    slug,
    // The device re-checks the URL against the same sites and pins git to the address it validated (07.22-13).
    source: clone
      ? { kind: "clone", url: clone.url, allowedHosts: clone.allowedHosts }
      : input.source.kind === "folder"
        ? input.source
        : { kind: "empty" },
    deadlineMs,
  });
  // The command id IS the creation id: the device's result and ack name it (`requestId`, `commandId`).
  await hub.enqueue(tx, {
    id: row.id,
    deviceId: d.id,
    workSessionId: scratch?.sessionId ?? null,
    kind: scratch ? "scratch.convert" : "project.create",
    payload: scratch
      ? ScratchConvertPayload.parse({
          scratchId: scratch.projectId,
          projectId: scratch.projectId,
          teamFolder: { unitId: folderGroup.id, name: folderGroup.name },
          name,
          slug,
          git: scratch.git,
        })
      : payload,
  });
  // D-21, Pitfall 1: the creation ends `expired` at its expiry unless the device answered first (same transaction).
  const expiry: JobData<"work_project.creation_expire"> = {
    organizationId: actor.organizationId,
    creationId: row.id,
  };
  await core.jobs.sendInTx(tx, "work_project.creation_expire", expiry, {
    startAfter: new Date(row.expiresAt),
  });
  await core.audit.record(tx, {
    action: "work_project.creation_requested",
    resourceType: "work_project_creation",
    resourceId: row.id,
    deviceId: d.id,
    clientKind: actor.clientKind,
    // Ids, the source kind and a copy's host only (D-08): never the folder, a path or the URL.
    metadata: {
      creationId: row.id,
      ...(parent ? { parentId: parent.id } : { personal: true }),
      deviceId: d.id,
      source: row.source,
      ...(row.cloneHost !== null ? { cloneHost: row.cloneHost } : {}),
    },
  });
  return { ok: true, creation: toCreation(row) };
}

/** The sentence of each clone refusal (fixed: never the URL, which may carry a pasted token). */
const CLONE_REFUSED: Record<
  "clone_url_invalid" | "clone_host_not_allowed" | "clone_address_refused",
  string
> = {
  clone_url_invalid: "Use an https link to a repository, without a password or token in it",
  clone_host_not_allowed: "Your organization doesn't allow copying from this site",
  clone_address_refused: "This site can't be reached safely from the device",
};

const nameTaken = (name: string): Extract<CreateWorkProjectResult, { ok: false }> => ({
  ok: false,
  code: "name_taken",
  message: `This team already has a project named "${name}"`,
});

type DeviceRow = typeof devices.$inferSelect;

/** A server, or the actor's own computer (UI-SPEC § 2.3): never another member's desktop. */
function isCreationHost(d: Pick<DeviceRow, "hostKind" | "ownerUserId">, userId: string): boolean {
  return d.hostKind === "service" || (d.hostKind === "desktop" && d.ownerUserId === userId);
}

/** ADR-0106: why a device can't create a project right now (null = it can), in the order a person would fix it. */
function notReadyReason(
  d: Pick<DeviceRow, "status" | "projectCreateVersion" | "projectRootConfigured" | "projectCreateEnabled">,
): WorkProjectCreationTarget["reason"] {
  if (d.status !== "online") return "offline";
  if (d.projectCreateVersion === null) return "too_old";
  if (!d.projectRootConfigured) return "no_root";
  if (!d.projectCreateEnabled) return "off";
  return null;
}

/** The device announced project creation with a managed root set up, and its switch is on (R1). */
export function acceptsCreation(
  d: Pick<DeviceRow, "projectCreateVersion" | "projectRootConfigured" | "projectCreateEnabled">,
): boolean {
  return d.projectCreateVersion !== null && d.projectRootConfigured && d.projectCreateEnabled;
}

// ---------------------------------------------------------------- routes

/** A refused creation as an HTTP error: the fixed code, the resolver's denial when it refused. */
export function creationError(r: Extract<CreateWorkProjectResult, { ok: false }>): HttpError {
  switch (r.code) {
    case "not_allowed":
      return new AuthzDeniedError(r.denial!);
    case "device_not_usable":
      return r.denial
        ? new CodedAuthzDeniedError(r.denial, "device_not_usable", r.message)
        : new HttpError(403, "device_not_usable", r.message);
    case "unit_not_found":
    case "device_not_found":
      return notFound(r.message, r.code);
    case "parent_invalid":
    case "clone_url_invalid":
    case "clone_host_not_allowed":
    case "clone_address_refused":
      return badRequest(r.message, r.code);
    case "name_taken":
    case "device_offline":
    case "device_not_accepting":
    case "clone_unsupported":
    case "folder_unsupported":
      return conflict(r.message, r.code);
    // T-07.22-12-05: a per-member cap on waiting work, like a rate limit.
    case "too_many_pending":
      return new HttpError(429, r.code, r.message);
  }
}

/** A resolver denial answered with this flow's own code (still audited as `authz.denied` by the error handler). */
class CodedAuthzDeniedError extends AuthzDeniedError {
  override readonly code: string;
  constructor(denial: AuthzDenial, code: string, message: string) {
    super(denial, { message });
    this.code = code;
  }
}

const CreationParams = z.object({ id: z.uuid() });

export function registerProjectCreationRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  hub: DeviceHub,
  opts: { cloneLookup?: CloneLookup } = {},
): void {
  const tags = ["work-session"];
  const requireUser = core.identity.requireUser;
  // The Work Zone page gate (as `GET /work-projects`): a member whose Work Zone is off reads neither.
  const workZone = {
    config: { authz: "user" as const },
    preHandler: [requireUser, perms.requirePermission("work_session.read")],
  };

  // The device would create the folder and the server then refuse its announcement: say no before anything is made.
  const CreationBody = WorkProjectCreationRequest.refine((b) => projectNameAnnounceable(b.name), {
    path: ["name"],
    message: "invalid_project_name",
  });
  app.post(
    "/work-projects/creations",
    {
      config: { authz: "user" },
      preHandler: requireUser,
      schema: { tags, body: CreationBody, response: { 202: WorkProjectCreation } },
    },
    async (req, reply) => {
      const creation = await core.db.withTenant(tenant(req), async (tx) => {
        const deps = { core, perms, hub, ...(opts.cloneLookup ? { cloneLookup: opts.cloneLookup } : {}) };
        const result = await createWorkProject(tx, deps, authOf(req), req.body);
        // The resolver decided `work_project.create` and `device.use` inside createWorkProject.
        markDecided(req);
        if (!result.ok) throw creationError(result);
        return result.creation;
      });
      return reply.code(202).send(creation);
    },
  );

  app.get(
    "/work-projects/creations/:id",
    { ...workZone, schema: { tags, params: CreationParams, response: { 200: WorkProjectCreation } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        // Requester only: the requester-only policy hides anyone else's creation (an admin's too), and the id check
        // says so explicitly. Unknown and foreign ids answer the same 404.
        const [row] = await tx
          .select()
          .from(workProjectCreations)
          .where(
            and(
              eq(workProjectCreations.id, req.params.id),
              eq(workProjectCreations.requestedBy, authOf(req).userId),
            ),
          )
          .limit(1);
        if (!row) throw notFound();
        return toCreation(row);
      }),
  );

  app.get(
    "/work-projects/creation-targets",
    { ...workZone, schema: { tags, response: { 200: WorkProjectCreationTargets } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        markDecided(req);
        return creationTargets(tx, perms, userId);
      }),
  );
}

// ---------------------------------------------------------------- the device's answer (D-21)

export interface DeviceProjectHandlerDeps {
  svc: WorkSessionService;
  afterCreation?: (tx: Tx, creation: CreationRow, unitId: string, folderId: string) => Promise<void>;
  /** ADR-0185: a personal project a chat card asked for was added. Its failure never undoes the project. */
  afterPersonal?: (tx: Tx, creation: CreationRow, folderId: string) => Promise<void>;
  /** ADR-0185: one a chat card asked for was not added. Its failure never undoes the settled creation. */
  afterFailure?: (tx: Tx, creation: CreationRow) => Promise<void>;
  core: Core;
  perms: PermissionService;
  /** Expiry closes the creation's command so a reconnecting device never receives it (Pitfall 1). */
  hub: Pick<DeviceHub, "supersedeCommands">;
}

/** The stored error of a creation's command closed at its expiry (never delivered after it, Pitfall 1). */
export const COMMAND_SUPERSEDED_EXPIRED = "superseded: the creation expired";

/** How a daemon older than 07.22 acks a command kind it does not know (as `account-pool/device-sign-ins.ts`). */
const OLD_DAEMON_ACK = "invalid command frame";

/** Why a creation failed, from the device's ack (`origin: "device"`) or the hub (`origin: "hub"`). */
function failureCode(ok: boolean, error: string | null, origin: "device" | "hub"): WorkProjectCreationError {
  // An ok ack with no accepted result: an older daemon acks unknown commands with success (07.22-02).
  if (ok) return "invalid";
  if (origin === "hub") return "undeliverable";
  // A daemon whose protocol has no `project.create` refuses the frame itself.
  if (error === OLD_DAEMON_ACK) return "runtime_too_old";
  return ProjectCreateErrorCode.safeParse(error).data ?? "create_failed";
}

/**
 * D-01 (Pattern 10): who is told about a new team project under `parent`: the active (not deactivated) leads of the
 * parent, or, when it has none, of the nearest ancestor that has some; never `creatorId`. Read in the caller's tenant
 * transaction (RLS and the explicit organization filter), in ascending id order. A creator who is the parent's only lead
 * tells nobody: the unit that has leads is the one asked, and its lead already knows.
 */
export async function leadNoticeRecipients(
  tx: Tx,
  parent: { id: string; path: string[] },
  creatorId: string,
): Promise<string[]> {
  const chain = parent.path.includes(parent.id) ? parent.path : [...parent.path, parent.id];
  const leads = await tx
    .select({ unitId: unitMemberships.unitId, userId: unitMemberships.userId })
    .from(unitMemberships)
    .innerJoin(
      orgMembers,
      and(
        eq(orgMembers.organizationId, unitMemberships.organizationId),
        eq(orgMembers.userId, unitMemberships.userId),
      ),
    )
    .where(
      and(
        eq(unitMemberships.organizationId, tenantOf(tx).organizationId),
        inArray(unitMemberships.unitId, chain),
        eq(unitMemberships.role, "lead"),
        isNull(orgMembers.deactivatedAt),
      ),
    );
  // The parent first, then upwards: the first unit with any active lead decides.
  for (const unitId of [...chain].reverse()) {
    const here = leads.filter((l) => l.unitId === unitId).map((l) => l.userId);
    if (here.length === 0) continue;
    return [...new Set(here)].filter((id) => id !== creatorId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return [];
}

/**
 * The project handler the hub calls for the device's `project.create.result` frames and `project.create` acks. A result
 * is accepted only for a PENDING, unexpired creation of the authenticated device; anything else is ignored and logged
 * (T-07.22-07-03). On success, in the requester's tenant: `work_project.create` is decided again, the team project is
 * created through the organization module's `createUnit` (the requester joins it), the folder row is upserted as
 * `projects.sync` does, linked, and the creation marked done; audited and announced by ids only.
 */
export function createDeviceProjectHandler(deps: DeviceProjectHandlerDeps) {
  const { core, perms, hub } = deps;

  /** ADR-0185: the chat card that asked hears the outcome; its failure is logged and undoes nothing else. */
  const tellCard = (tx: Tx, creation: CreationRow, tell: (tx: Tx, creation: CreationRow) => Promise<void>) =>
    withSavepoint(
      tx,
      (sp) => tell(sp, creation),
      () => true,
    ).catch((err: unknown) =>
      core.log.warn(
        { creationId: creation.id, error: (err as Error | undefined)?.name },
        "the card of a personal project was not updated",
      ),
    );

  /** Mark a pending creation of `device` failed (user-less: the requester-only policy lets it through). */
  async function fail(
    device: VerifiedDeviceSocket,
    creationId: string,
    code: WorkProjectCreationError,
    actorKind: "device" | "system",
  ): Promise<void> {
    await withDeviceSocket(core, device, null, async (tx) => failIn(tx, device, creationId, code, actorKind));
  }

  /**
   * Settle a pending creation of `device` as failed, audit it and tell its requester, in `tx` (one transaction per
   * event). Returns false when it was no longer pending (a late ack, expiry or result changes nothing).
   */
  async function failIn(
    tx: Tx,
    device: Pick<DeviceRef, "deviceId">,
    creationId: string,
    code: WorkProjectCreationError,
    actorKind: "device" | "system",
  ): Promise<boolean> {
    const [row] = await tx
      .update(workProjectCreations)
      .set({ state: "failed", errorCode: code, finishedAt: sql`now()` })
      .where(
        and(
          eq(workProjectCreations.id, creationId),
          eq(workProjectCreations.deviceId, device.deviceId),
          eq(workProjectCreations.state, "pending"),
        ),
      )
      .returning();
    if (!row) return false;
    await updateWorkProjectCard(tx, core, row.cardMessageId);
    if (row.cardMessageId && deps.afterFailure) await tellCard(tx, row, deps.afterFailure);
    await core.audit.record(tx, {
      action: "work_project.creation_failed",
      resourceType: "work_project_creation",
      resourceId: row.id,
      actorKind,
      actorId: actorKind === "device" ? device.deviceId : null,
      userId: row.requestedBy,
      deviceId: row.deviceId,
      result: "error",
      metadata: {
        creationId: row.id,
        ...(row.parentUnitId ? { parentId: row.parentUnitId } : { personal: true }),
        deviceId: row.deviceId,
        error: code,
      },
    });
    await core.realtime.appendEvent(tx, `user:${row.requestedBy}`, EventTypes.workProjectCreation, {
      creationId: row.id,
    });
    return true;
  }

  async function onProjectCreateResult(
    device: VerifiedDeviceSocket,
    frame: ProjectCreateResultFrame,
  ): Promise<void> {
    const [found] = await withDeviceSocket(core, device, null, (tx) =>
      tx
        .select({ requestedBy: workProjectCreations.requestedBy })
        .from(workProjectCreations)
        .where(
          and(
            eq(workProjectCreations.id, frame.requestId),
            eq(workProjectCreations.deviceId, device.deviceId),
            eq(workProjectCreations.state, "pending"),
          ),
        ),
    );
    if (!found) {
      core.log.warn(
        { deviceId: device.deviceId, requestId: frame.requestId },
        "project.create.result ignored: no pending creation of this device",
      );
      return;
    }
    await withDeviceSocket(core, device, found.requestedBy, async (tx) => {
      // Locked and re-checked in the requester's transaction: a concurrent ack, expiry or second result loses.
      const [creation] = await tx
        .select()
        .from(workProjectCreations)
        .where(
          and(
            eq(workProjectCreations.id, frame.requestId),
            eq(workProjectCreations.deviceId, device.deviceId),
            eq(workProjectCreations.state, "pending"),
            gt(workProjectCreations.expiresAt, sql`now()`),
          ),
        )
        .for("update");
      if (!creation) {
        core.log.warn(
          { deviceId: device.deviceId, requestId: frame.requestId },
          "project.create.result ignored: the creation expired or was settled",
        );
        return;
      }
      if (creation.parentUnitId === null) {
        await settlePersonal(tx, device, creation, frame);
        return;
      }
      const [parent] = await tx
        .select({ id: orgUnits.id, path: orgUnits.path })
        .from(orgUnits)
        .where(eq(orgUnits.id, creation.parentUnitId));
      // The person may have lost the right meanwhile (left the team, Work Zone switched off): no team project. The
      // folder stays on the device as one of its unlinked folders (documented, Pitfall 1).
      const allowed =
        parent !== undefined &&
        (
          await perms.decide(
            tx,
            { kind: "user", userId: creation.requestedBy },
            "work_project.create",
            unitResource(parent),
          )
        ).allowed;
      if (!allowed || !parent) {
        await failIn(tx, device, creation.id, "no_longer_allowed", "system");
        return;
      }
      // Principle 7, defence in depth: the strict frame already refuses extra fields; no field may look like a path.
      const [announced] = sanitizeAnnouncements([frame.project]);
      if (!announced) {
        await failIn(tx, device, creation.id, "invalid", "device");
        return;
      }
      // A folder row already linked to a team project is never re-pointed by a device's answer.
      const [existing] = await tx
        .select({
          id: projects.id,
          linked: workProjectRepos.unitId,
          kind: projects.kind,
        })
        .from(projects)
        .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
        .where(
          and(
            eq(projects.deviceId, device.deviceId),
            eq(projects.localId, announced.localId),
            isNull(projects.folderPreparationId),
          ),
        );
      // Only a conversion command for this exact private folder may promote its row. A normal device
      // announcement or a replay naming somebody else's local id can never link a temporary folder.
      const moved = creation.scratchSessionId ? await deps.svc.lock(tx, creation.scratchSessionId) : null;
      if (creation.scratchSessionId) {
        const [command] = await tx
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, creation.id),
              eq(deviceCommands.kind, "scratch.convert"),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.workSessionId, creation.scratchSessionId),
            ),
          );
        const expected = ScratchConvertPayload.safeParse(command?.payload);
        const [host] = await tx
          .select()
          .from(devices)
          .where(and(eq(devices.id, device.deviceId), isNull(devices.revokedAt)));
        if (
          host?.hostKind !== "service" ||
          !(
            await perms.decide(
              tx,
              { kind: "user", userId: creation.requestedBy },
              "device.use",
              deviceFacts(host, creation.requestedBy, await loadDeviceAccess(tx, creation.requestedBy)),
            )
          ).allowed
        ) {
          await failIn(tx, device, creation.id, "no_longer_allowed", "system");
          return;
        }
        if (
          !moved ||
          moved.createdBy !== creation.requestedBy ||
          moved.deviceId !== device.deviceId ||
          moved.status === "archived" ||
          !expected.success ||
          expected.data.projectId !== moved.projectId ||
          announced.localId !== scratchLocalId(moved.projectId) ||
          announced.git !== expected.data.git ||
          announced.gitRemote !== null ||
          existing?.kind !== "scratch" ||
          existing.id !== moved.projectId
        ) {
          await failIn(tx, device, creation.id, "invalid", "device");
          return;
        }
      } else if (existing?.kind === "scratch" || announced.localId.startsWith("scratch_")) {
        await failIn(tx, device, creation.id, "invalid", "device");
        return;
      }
      if (existing?.linked) {
        await failIn(
          tx,
          device,
          creation.id,
          creation.source === "folder" ? "folder_in_use" : "invalid",
          "device",
        );
        return;
      }
      if (creation.source === "folder") {
        // ADR-0128: the folder's owner chose it. A folder that was already a project keeps its audience: joining a team
        // is the link flow's decision, which says what changes. A sync never made this creation's row (`unconfirmed`).
        const [host] = await tx
          .select({ owner: devices.ownerUserId })
          .from(devices)
          .where(and(eq(devices.id, device.deviceId), isNull(devices.revokedAt)));
        if (host?.owner !== creation.requestedBy) {
          await failIn(tx, device, creation.id, "no_longer_allowed", "system");
          return;
        }
        if (existing) {
          await failIn(tx, device, creation.id, "folder_in_use", "device");
          return;
        }
      }

      // The folder row exactly as `projects.sync` writes it, so the link never waits for the next sync. Written before
      // the team project: when the name was taken meanwhile, the folder still exists on the device and stays one of
      // its unlinked folders (D-21). A folder the person already had never stays behind that way (ADR-0128): its row
      // and the team project are written together or not at all.
      const writeFolder = async (db: Tx) => {
        const [row] = await db
          .insert(projects)
          .values({
            organizationId: device.organizationId,
            deviceId: device.deviceId,
            localId: announced.localId,
            name: announced.name,
            gitRemote: announced.gitRemote,
            defaultBranch: announced.defaultBranch,
            git: announced.git ?? null,
            createdBy: device.ownerUserId,
          })
          .onConflictDoUpdate({
            target: [projects.deviceId, projects.localId],
            setWhere: and(eq(projects.kind, "folder"), isNull(projects.folderPreparationId)),
            set: {
              name: announced.name,
              gitRemote: announced.gitRemote,
              defaultBranch: announced.defaultBranch,
              git: announced.git ?? null,
              removedAt: null,
            },
          })
          .returning({ id: projects.id });
        return row;
      };
      const chosen = creation.source === "folder";
      let folder = moved ? { id: moved.projectId } : chosen ? undefined : await writeFolder(tx);
      if (!folder && !chosen) {
        await failIn(tx, device, creation.id, "invalid", "device");
        return;
      }

      let unitId: string;
      try {
        // D-21: the team project only now, through the one unit-creation path (audited, the requester joins it).
        const unit = await withSavepoint(
          tx,
          async (sp) => {
            if (chosen) folder = await writeFolder(sp);
            return createUnit(core, sp, {
              kind: "project",
              name: creation.name,
              parentId: creation.parentUnitId,
              createdBy: creation.requestedBy,
            });
          },
          () => true,
        );
        unitId = unit.id;
      } catch (err) {
        // The name was taken meanwhile by a project created without a folder (`POST /work-projects`); only that
        // refusal (the sibling-name constraint, as `createUnit` reports it) is a failed creation.
        if (err instanceof HttpError && err.code === "unit_name_taken") {
          await failIn(tx, device, creation.id, "name_taken", "system");
          return;
        }
        throw err;
      }
      if (moved) {
        await tx
          .update(projects)
          .set({
            kind: "folder",
            name: creation.name,
            expiresAt: null,
            scratchNotifiedAt: null,
            scratchReady: false,
            git: announced.git ?? false,
            defaultBranch: announced.defaultBranch,
            gitRemote: null,
          })
          .where(eq(projects.id, moved.projectId));
      }
      await tx.insert(workProjectRepos).values({
        organizationId: device.organizationId,
        projectId: folder!.id,
        deviceId: device.deviceId,
        unitId,
        linkedBy: creation.requestedBy,
      });
      await tx
        .update(workProjectCreations)
        .set({
          state: "done",
          unitId,
          projectId: folder!.id,
          folder: frame.folder,
          suffixed: frame.suffixed,
          finishedAt: sql`now()`,
        })
        .where(eq(workProjectCreations.id, creation.id));
      if (moved) {
        if (resetThreadAfterMove(moved.runtime)) {
          await tx.update(workSessions).set({ runtimeSessionId: null }).where(eq(workSessions.id, moved.id));
          moved.runtimeSessionId = null;
          await core.realtime.appendEvent(tx, wsTopic(moved.id), EventTypes.workSessionEvent, {
            at: new Date().toISOString(),
            event: { type: "runtime.thread_reset", projectName: creation.name, runtime: moved.runtime },
          });
        }
        await deps.svc.restart(tx, moved);
        await core.audit.record(tx, {
          action: "work_session.scratch_converted",
          resourceType: "work_session",
          resourceId: moved.id,
          sessionId: moved.id,
          deviceId: device.deviceId,
          metadata: { projectId: moved.projectId, unitId, creationId: creation.id },
        });
      }
      if (creation.approvalId) await deps.afterCreation?.(tx, creation, unitId, folder!.id);
      await core.audit.record(tx, {
        action: "work_project.created",
        resourceType: "org_unit",
        resourceId: unitId,
        deviceId: device.deviceId,
        // Ids and the source kind only (D-08): never the folder, a path or a URL.
        metadata: {
          creationId: creation.id,
          unitId,
          parentId: creation.parentUnitId,
          deviceId: device.deviceId,
          projectId: folder!.id,
          source: creation.source,
        },
      });
      await core.realtime.appendEvent(tx, orgTopic(device.organizationId), EventTypes.workProjectUpdated, {
        unitId,
      });
      // The requester's creation event and the leads' notice (D-01), every `user:` stream in ascending id order (the
      // stream lock order of every fan-out, realtime/service.ts `lockStreams`).
      const notice: WorkProjectCreatedEvent = {
        unitId,
        parentId: parent.id,
        actorId: creation.requestedBy,
      };
      const userAppends = [
        {
          userId: creation.requestedBy,
          type: EventTypes.workProjectCreation,
          payload: { creationId: creation.id } as object,
        },
        ...(await leadNoticeRecipients(tx, parent, creation.requestedBy)).map((userId) => ({
          userId,
          type: EventTypes.workProjectCreated,
          payload: notice as object,
        })),
      ].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
      for (const e of userAppends) await core.realtime.appendEvent(tx, `user:${e.userId}`, e.type, e.payload);
    });
  }

  /**
   * ADR-0106: the device created a personal project's folder. In the requester's transaction (the creation is locked):
   * the device is still theirs and usable and they may still start sessions; the folder row is written as `projects.sync`
   * writes it, marked `personal` (private to its creator), never linked to a team project. Ids only in audit and events.
   */
  async function settlePersonal(
    tx: Tx,
    device: VerifiedDeviceSocket,
    creation: CreationRow,
    frame: ProjectCreateResultFrame,
  ): Promise<void> {
    const principal = { kind: "user" as const, userId: creation.requestedBy };
    const [host] = await tx
      .select()
      .from(devices)
      .where(and(eq(devices.id, device.deviceId), isNull(devices.revokedAt)));
    const still =
      host !== undefined &&
      host.ownerUserId === creation.requestedBy &&
      (await perms.decide(tx, principal, "work_session.create", orgResource())).allowed &&
      (
        await perms.decide(
          tx,
          principal,
          "device.use",
          deviceFacts(host, creation.requestedBy, await loadDeviceAccess(tx, creation.requestedBy)),
        )
      ).allowed;
    if (!still) {
      await failIn(tx, device, creation.id, "no_longer_allowed", "system");
      return;
    }
    const [announced] = sanitizeAnnouncements([frame.project]);
    if (!announced || announced.localId.startsWith("scratch_")) {
      await failIn(tx, device, creation.id, "invalid", "device");
      return;
    }
    // A brand-new folder row only. An existing row (a shared folder, another member's sessions) is never taken over:
    // its creator is never overwritten and it is never made private by a device's answer. The one exception is the
    // row this very creation produced when the device re-announced it before the (replayed) result after a reconnect:
    // a folder of the requester, created after the request, linked to no team project and with no session yet.
    const [existing] = await tx
      .select({
        id: projects.id,
        kind: projects.kind,
        createdBy: projects.createdBy,
        personal: projects.personal,
        preparation: projects.folderPreparationId,
        linked: workProjectRepos.unitId,
        fresh: sql<boolean>`${projects.createdAt} >= ${creation.createdAt}`,
        // Every session on the folder, whoever started it (a definer count: the requester's RLS hides others').
        sessions: sql<number>`app.work_project_repo_session_count(${projects.id})`,
      })
      .from(projects)
      .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
      .where(and(eq(projects.deviceId, device.deviceId), eq(projects.localId, announced.localId)));
    let folder: { id: string } | undefined;
    if (existing) {
      const ours =
        creation.source !== "folder" &&
        existing.kind === "folder" &&
        existing.preparation === null &&
        existing.linked === null &&
        existing.createdBy === creation.requestedBy &&
        existing.fresh &&
        Number(existing.sessions) === 0;
      if (!ours) {
        await failIn(
          tx,
          device,
          creation.id,
          creation.source === "folder" ? "folder_in_use" : "invalid",
          "device",
        );
        return;
      }
      [folder] = await tx
        .update(projects)
        .set({ personal: true, removedAt: null })
        .where(and(eq(projects.id, existing.id), eq(projects.createdBy, creation.requestedBy)))
        .returning({ id: projects.id });
    } else {
      [folder] = await tx
        .insert(projects)
        .values({
          organizationId: device.organizationId,
          deviceId: device.deviceId,
          localId: announced.localId,
          name: announced.name,
          gitRemote: announced.gitRemote,
          defaultBranch: announced.defaultBranch,
          git: announced.git ?? null,
          createdBy: creation.requestedBy,
          personal: true,
        })
        // A row this transaction cannot see (another member's private one) conflicts: refused below.
        .onConflictDoNothing({ target: [projects.deviceId, projects.localId] })
        .returning({ id: projects.id });
    }
    if (!folder) {
      await failIn(tx, device, creation.id, "invalid", "device");
      return;
    }
    await tx
      .update(workProjectCreations)
      .set({
        state: "done",
        projectId: folder.id,
        folder: frame.folder,
        suffixed: frame.suffixed,
        finishedAt: sql`now()`,
      })
      .where(eq(workProjectCreations.id, creation.id));
    await core.audit.record(tx, {
      action: "work_project.created",
      resourceType: "project",
      resourceId: folder.id,
      deviceId: device.deviceId,
      // Ids and the source kind only (D-08): never the folder, a path or a URL.
      metadata: {
        creationId: creation.id,
        personal: true,
        deviceId: device.deviceId,
        projectId: folder.id,
        source: creation.source,
      },
    });
    if (creation.cardMessageId && deps.afterPersonal) {
      const { afterPersonal } = deps;
      const added = folder.id;
      await tellCard(tx, creation, (sp) => afterPersonal(sp, creation, added));
    }
    await core.realtime.appendEvent(tx, orgTopic(device.organizationId), EventTypes.projectUpdated, {
      deviceId: device.deviceId,
      count: 1,
    });
    await core.realtime.appendEvent(tx, `user:${creation.requestedBy}`, EventTypes.workProjectCreation, {
      creationId: creation.id,
    });
  }

  /**
   * The `work_project.creation_expire` job (D-21, Pitfall 1), in a user-less tenant transaction of the creation's
   * organization: a creation still pending at its expiry fails `expired` and its command is superseded, so a device that
   * reconnects later never runs it; a late result is then ignored. A creation already settled changes nothing. A job
   * that runs early (a clock step) schedules itself again at the expiry.
   */
  async function expireCreation(data: JobData<"work_project.creation_expire">): Promise<void> {
    await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
      const [creation] = await tx
        .select({
          id: workProjectCreations.id,
          deviceId: workProjectCreations.deviceId,
          expiresAt: workProjectCreations.expiresAt,
          due: sql<boolean>`${workProjectCreations.expiresAt} <= now()`,
        })
        .from(workProjectCreations)
        .where(and(eq(workProjectCreations.id, data.creationId), eq(workProjectCreations.state, "pending")))
        .for("update");
      if (!creation) return;
      if (!creation.due) {
        await core.jobs.sendInTx(tx, "work_project.creation_expire", data, {
          startAfter: new Date(creation.expiresAt),
        });
        return;
      }
      if (await failIn(tx, { deviceId: creation.deviceId }, creation.id, "expired", "system")) {
        await hub.supersedeCommands(tx, creation.deviceId, [creation.id], COMMAND_SUPERSEDED_EXPIRED);
      }
    });
  }

  async function onProjectCommandResult(
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin: "device" | "hub",
  ): Promise<void> {
    // A success ack after an accepted result finds the creation done and changes nothing.
    await fail(device, command.id, failureCode(ok, error, origin), origin === "device" ? "device" : "system");
  }

  return { onProjectCreateResult, onProjectCommandResult, expireCreation };
}

/**
 * OCW-006: the devices `userId` may use (`device.use`, not revoked) that `creationTargets` leaves out, each with the
 * first reason it does, so the agent's tool can say why a device the person sees in the Work Zone is not offered.
 * A device the person may not use is never named (its name is not theirs to read here). Servers first, then by name.
 */
export async function creationGaps(
  tx: Tx,
  perms: PermissionService,
  userId: string,
): Promise<WorkProjectCreationGap[]> {
  const rows = await tx.select().from(devices).where(isNull(devices.revokedAt));
  const access = await loadDeviceAccess(tx, userId);
  const gaps: WorkProjectCreationGap[] = [];
  for (const d of rows) {
    if (d.hostKind !== "service" && d.hostKind !== "desktop") continue;
    const reason = !isCreationHost(d, userId)
      ? "not_your_computer"
      : d.status !== "online"
        ? "offline"
        : d.projectCreateVersion === null
          ? "update_needed"
          : !d.projectRootConfigured
            ? "no_projects_folder"
            : !d.projectCreateEnabled
              ? "creation_off"
              : null;
    if (reason === null) continue;
    if (
      !(await perms.decide(tx, { kind: "user", userId }, "device.use", deviceFacts(d, userId, access)))
        .allowed
    )
      continue;
    gaps.push({ name: d.name, hostKind: d.hostKind, reason });
  }
  gaps.sort((a, b) => {
    if (a.hostKind !== b.hostKind) return a.hostKind === "service" ? -1 : 1;
    const [na, nb] = [a.name.toLowerCase(), b.name.toLowerCase()];
    return na < nb ? -1 : na > nb ? 1 : 0;
  });
  return gaps.slice(0, WORK_PROJECT_GAPS_MAX);
}

export async function creationTargets(
  tx: Tx,
  perms: PermissionService,
  userId: string,
): Promise<WorkProjectCreationTargets> {
  // Every device that can create now, and (ADR-0106) every device of the viewer's own whatever its state, so Where
  // names each of their computers and says why one can't create.
  const rows = await tx
    .select()
    .from(devices)
    .where(
      and(
        isNull(devices.revokedAt),
        or(
          eq(devices.ownerUserId, userId),
          and(
            eq(devices.status, "online"),
            isNotNull(devices.projectCreateVersion),
            eq(devices.projectRootConfigured, true),
            eq(devices.projectCreateEnabled, true),
          ),
        ),
      ),
    );
  const access = await loadDeviceAccess(tx, userId);
  const usable: DeviceRow[] = [];
  for (const d of rows)
    if (
      (await perms.decide(tx, { kind: "user", userId }, "device.use", deviceFacts(d, userId, access))).allowed
    )
      usable.push(d);
  const targets: WorkProjectCreationTarget[] = usable.flatMap((d) => {
    if (!isCreationHost(d, userId) || (d.hostKind !== "service" && d.hostKind !== "desktop")) return [];
    const reason = notReadyReason(d);
    // Another member's server is offered only while it can create; an own device always, with its reason.
    if (reason !== null && d.ownerUserId !== userId) return [];
    return [
      {
        deviceId: d.id,
        name: d.name,
        hostKind: d.hostKind,
        online: d.status === "online",
        mine: d.ownerUserId === userId,
        clone: d.projectCloneSupported,
        folders: d.ownerUserId === userId && d.projectFoldersSupported,
        ready: reason === null,
        reason,
      },
    ];
  });
  // Servers first, then by name (case-insensitive), then id (UI-SPEC § 2.3).
  targets.sort((a, b) => {
    if (a.hostKind !== b.hostKind) return a.hostKind === "service" ? -1 : 1;
    const [na, nb] = [a.name.toLowerCase(), b.name.toLowerCase()];
    if (na !== nb) return na < nb ? -1 : 1;
    return a.deviceId < b.deviceId ? -1 : 1;
  });
  const [policy] = await tx
    .select({ hosts: workZonePolicies.allowedCloneHosts })
    .from(workZonePolicies)
    .limit(1);
  return { devices: targets, cloneHosts: policy?.hosts ?? [...DEFAULT_CLONE_HOSTS] };
}
