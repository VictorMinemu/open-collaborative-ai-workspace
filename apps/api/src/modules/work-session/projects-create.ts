import {
  type AuthzDenial,
  DEFAULT_CLONE_HOSTS,
  EventTypes,
  folderSlug,
  ProjectCreateErrorCode,
  ProjectCreatePayload,
  type ProjectCreateResultFrame,
  WorkProjectCreation,
  WorkProjectCreationError,
  WorkProjectCreationRequest,
  type WorkProjectCreationTarget,
  WorkProjectCreationTargets,
} from "@ocw/contracts";
import {
  devices,
  orgUnits,
  projects,
  type Tx,
  tenantOf,
  withSavepoint,
  workProjectCreations,
  workProjectRepos,
  workZonePolicies,
} from "@ocw/db";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import {
  type DeviceCommandRow,
  type DeviceHub,
  type DeviceRef,
  deviceFacts,
  loadDeviceAccess,
  sanitizeAnnouncements,
} from "../device";
import {
  AuthzDeniedError,
  createUnit,
  orgTopic,
  type PermissionService,
  unitResource,
} from "../organization";
import type { WorkSessionActor } from "./start";

/**
 * Phase 07.22-07 (D-04, D-07, D-08, D-16, D-21; WZE-01): creating a team project together with its first folder.
 *
 * `createWorkProject` is the ONE creation path: `POST /api/v1/work-projects/creations` calls it for the signed-in
 * member, and the personal agent's tool (K6, a later phase) will call it for the person it acts for, so both pass the
 * same checks. It reserves the name (a pending `work_project_creations` row) and sends the device a `project.create`
 * command; nothing else is written. The team project (`org_units` kind `project`) exists only once the device reports
 * the folder it created (`createDeviceProjectHandler`, D-21): a failure on the device never leaves an orphan.
 *
 * The device decides where the folder goes (its managed root, a stable team folder, the slug; principle 7): the API
 * stores and audits only ids, the slug and the device's root-relative folder, never an absolute path or a URL.
 */

/** Why a creation was refused at request time. Every one is returned before the first write. */
export type WorkProjectCreationCode =
  | "not_allowed"
  | "parent_invalid"
  | "name_taken"
  | "device_not_usable"
  | "device_offline"
  | "device_not_accepting"
  | "clone_unsupported";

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
  core: Pick<Core, "audit">;
  perms: PermissionService;
  hub: Pick<DeviceHub, "enqueue">;
}

/** How long a device has to create an empty folder; the creation expires 30 s after it (Pitfall 1). */
export const EMPTY_CREATE_DEADLINE_MS = 60_000;
const EXPIRY_GRACE_MS = 30_000;

const PARENT_INVALID = "Projects are created inside a team or a department";
const DEVICE_NOT_USABLE = "This device is not shared with you. Ask its owner to share it.";
const NOT_YOUR_COMPUTER = "Projects are created on a server or on your own computer";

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

export async function createWorkProject(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: WorkProjectCreationRequest,
): Promise<CreateWorkProjectResult> {
  const { core, perms, hub } = deps;
  // The transaction is the actor's own: RLS (the requester-only creations) and every audit row use its context.
  const ctx = tenantOf(tx);
  if (ctx.organizationId !== actor.organizationId || ctx.userId !== actor.userId) {
    throw new Error("createWorkProject must run in the actor's tenant transaction");
  }
  const principal = { kind: "user" as const, userId: actor.userId };
  const name = input.name.trim();

  // 1 The parent: a team or a department of this organization (D-13); unknown ids answer the same.
  const [parent] = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind, path: orgUnits.path })
    .from(orgUnits)
    .where(eq(orgUnits.id, input.parentId))
    .limit(1);
  if (!parent || parent.kind === "project") {
    return { ok: false, code: "parent_invalid", message: PARENT_INVALID };
  }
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
  // 3 The device: usable by the actor (own, shared or granted; never revoked), a server or the actor's own computer.
  const [d] = await tx
    .select()
    .from(devices)
    .where(and(eq(devices.id, input.deviceId), isNull(devices.revokedAt)))
    .limit(1);
  if (!d) return { ok: false, code: "device_not_usable", message: DEVICE_NOT_USABLE };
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
  // Pitfall 7, UI-SPEC § 2.3: never on another member's computer, even one shared with everyone.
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
  // 4 Copying from Git arrives with its URL checks (07.22-12).
  if (input.source.kind === "clone") {
    return {
      ok: false,
      code: "clone_unsupported",
      message: "Copying a project from Git is not available yet",
    };
  }
  // 5 The name is free under the parent: no project or unit of that name (case-insensitive).
  const [sibling] = await tx
    .select({ id: orgUnits.id })
    .from(orgUnits)
    .where(and(eq(orgUnits.parentId, parent.id), sql`lower(${orgUnits.name}) = lower(${name})`))
    .limit(1);
  if (sibling) return nameTaken(name);

  // ---- no refusal past this line but the reservation itself.
  const deadlineMs = EMPTY_CREATE_DEADLINE_MS;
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
            parentUnitId: parent.id,
            deviceId: d.id,
            name,
            slug,
            source: "empty",
            cloneHost: null,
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
    unitId: parent.id,
    teamName: parent.name,
    name,
    slug,
    source: { kind: "empty" },
    deadlineMs,
  });
  // The command id IS the creation id: the device's result and ack name it (`requestId`, `commandId`).
  await hub.enqueue(tx, {
    id: row.id,
    deviceId: d.id,
    workSessionId: null,
    kind: "project.create",
    payload,
  });
  await core.audit.record(tx, {
    action: "work_project.creation_requested",
    resourceType: "work_project_creation",
    resourceId: row.id,
    deviceId: d.id,
    clientKind: actor.clientKind,
    // Ids and the source kind only (D-08): never the folder, a path or a URL.
    metadata: { creationId: row.id, parentId: parent.id, deviceId: d.id, source: row.source },
  });
  return { ok: true, creation: toCreation(row) };
}

const nameTaken = (name: string): CreateWorkProjectResult => ({
  ok: false,
  code: "name_taken",
  message: `This team already has a project named "${name}"`,
});

type DeviceRow = typeof devices.$inferSelect;

/** A server, or the actor's own computer (UI-SPEC § 2.3): never another member's desktop. */
function isCreationHost(d: Pick<DeviceRow, "hostKind" | "ownerUserId">, userId: string): boolean {
  return d.hostKind === "service" || (d.hostKind === "desktop" && d.ownerUserId === userId);
}

/** The device announced project creation with a managed root set up, and its switch is on (R1). */
function acceptsCreation(
  d: Pick<DeviceRow, "projectCreateVersion" | "projectRootConfigured" | "projectCreateEnabled">,
): boolean {
  return d.projectCreateVersion !== null && d.projectRootConfigured && d.projectCreateEnabled;
}

// ---------------------------------------------------------------- routes

/** A refused creation as an HTTP error: the fixed code, the resolver's denial when it refused. */
function creationError(r: Extract<CreateWorkProjectResult, { ok: false }>): HttpError {
  switch (r.code) {
    case "not_allowed":
      return new AuthzDeniedError(r.denial!);
    case "device_not_usable":
      return r.denial
        ? new CodedAuthzDeniedError(r.denial, "device_not_usable", r.message)
        : new HttpError(403, "device_not_usable", r.message);
    case "parent_invalid":
    case "clone_unsupported":
      return badRequest(r.message, r.code);
    case "name_taken":
    case "device_offline":
    case "device_not_accepting":
      return conflict(r.message, r.code);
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
): void {
  const tags = ["work-session"];
  const requireUser = core.identity.requireUser;
  // The Work Zone page gate (as `GET /work-projects`): a member whose Work Zone is off reads neither.
  const workZone = {
    config: { authz: "user" as const },
    preHandler: [requireUser, perms.requirePermission("work_session.read")],
  };

  app.post(
    "/work-projects/creations",
    {
      config: { authz: "user" },
      preHandler: requireUser,
      schema: { tags, body: WorkProjectCreationRequest, response: { 202: WorkProjectCreation } },
    },
    async (req, reply) => {
      const creation = await core.db.withTenant(tenant(req), async (tx) => {
        const result = await createWorkProject(tx, { core, perms, hub }, authOf(req), req.body);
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
        const rows = await tx
          .select()
          .from(devices)
          .where(
            and(
              isNull(devices.revokedAt),
              eq(devices.status, "online"),
              isNotNull(devices.projectCreateVersion),
              eq(devices.projectRootConfigured, true),
              eq(devices.projectCreateEnabled, true),
            ),
          );
        const access = await loadDeviceAccess(tx, userId);
        const usable = await perms.filter(req, tx, rows, "device.use", (d) => deviceFacts(d, userId, access));
        const targets: WorkProjectCreationTarget[] = usable.flatMap((d) =>
          isCreationHost(d, userId) && (d.hostKind === "service" || d.hostKind === "desktop")
            ? [
                {
                  deviceId: d.id,
                  name: d.name,
                  hostKind: d.hostKind,
                  online: true,
                  mine: d.ownerUserId === userId,
                  clone: d.projectCloneSupported,
                },
              ]
            : [],
        );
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
      }),
  );
}

// ---------------------------------------------------------------- the device's answer (D-21)

export interface DeviceProjectHandlerDeps {
  core: Core;
  perms: PermissionService;
}

/** Why a creation failed, from the device's ack (`origin: "device"`) or the hub (`origin: "hub"`). */
function failureCode(ok: boolean, error: string | null, origin: "device" | "hub"): WorkProjectCreationError {
  // An ok ack with no accepted result: an older daemon acks unknown commands with success (07.22-02).
  if (ok) return "invalid";
  if (origin === "hub") return "undeliverable";
  return ProjectCreateErrorCode.safeParse(error).data ?? "create_failed";
}

/**
 * The project handler the hub calls for the device's `project.create.result` frames and `project.create` acks. A result
 * is accepted only for a PENDING, unexpired creation of the authenticated device; anything else is ignored and logged
 * (T-07.22-07-03). On success, in the requester's tenant: `work_project.create` is decided again, the team project is
 * created through the organization module's `createUnit` (the requester joins it), the folder row is upserted as
 * `projects.sync` does, linked, and the creation marked done; audited and announced by ids only.
 */
export function createDeviceProjectHandler(deps: DeviceProjectHandlerDeps) {
  const { core, perms } = deps;

  /** Mark a pending creation of `device` failed (user-less: the requester-only policy lets it through). */
  async function fail(
    device: DeviceRef,
    creationId: string,
    code: WorkProjectCreationError,
    actorKind: "device" | "system",
  ): Promise<void> {
    await core.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) =>
      failIn(tx, device, creationId, code, actorKind),
    );
  }

  async function failIn(
    tx: Tx,
    device: DeviceRef,
    creationId: string,
    code: WorkProjectCreationError,
    actorKind: "device" | "system",
  ): Promise<void> {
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
    if (!row) return;
    await core.audit.record(tx, {
      action: "work_project.creation_failed",
      resourceType: "work_project_creation",
      resourceId: row.id,
      actorKind,
      actorId: actorKind === "device" ? device.deviceId : null,
      userId: row.requestedBy,
      deviceId: row.deviceId,
      result: "error",
      metadata: { creationId: row.id, parentId: row.parentUnitId, deviceId: row.deviceId, error: code },
    });
    await core.realtime.appendEvent(tx, `user:${row.requestedBy}`, EventTypes.workProjectCreation, {
      creationId: row.id,
    });
  }

  async function onProjectCreateResult(device: DeviceRef, frame: ProjectCreateResultFrame): Promise<void> {
    const [found] = await core.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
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
    await core.db.withTenant(
      { organizationId: device.organizationId, userId: found.requestedBy },
      async (tx) => {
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
        if (!allowed) return failIn(tx, device, creation.id, "no_longer_allowed", "system");
        // Principle 7, defence in depth: the strict frame already refuses extra fields; no field may look like a path.
        const [announced] = sanitizeAnnouncements([frame.project]);
        if (!announced) return failIn(tx, device, creation.id, "invalid", "device");
        // A folder row already linked to a team project is never re-pointed by a device's answer.
        const [existing] = await tx
          .select({ id: projects.id, linked: workProjectRepos.unitId })
          .from(projects)
          .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
          .where(and(eq(projects.deviceId, device.deviceId), eq(projects.localId, announced.localId)));
        if (existing?.linked) return failIn(tx, device, creation.id, "invalid", "device");

        let unitId: string;
        try {
          // D-21: the team project only now, through the one unit-creation path (audited, the requester joins it).
          const unit = await withSavepoint(
            tx,
            (sp) =>
              createUnit(core, sp, {
                kind: "project",
                name: creation.name,
                parentId: creation.parentUnitId,
                createdBy: creation.requestedBy,
              }),
            () => true,
          );
          unitId = unit.id;
        } catch (err) {
          // The name was taken meanwhile by a project created without a folder (`POST /work-projects`).
          if (err instanceof HttpError && err.code === "unit_name_taken") {
            return failIn(tx, device, creation.id, "name_taken", "system");
          }
          throw err;
        }
        // The folder row exactly as `projects.sync` writes it, so the link never waits for the next sync.
        const [folder] = await tx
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
            set: {
              name: announced.name,
              gitRemote: announced.gitRemote,
              defaultBranch: announced.defaultBranch,
              git: announced.git ?? null,
              removedAt: null,
            },
          })
          .returning({ id: projects.id });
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
        await core.realtime.appendEvent(tx, `user:${creation.requestedBy}`, EventTypes.workProjectCreation, {
          creationId: creation.id,
        });
      },
    );
  }

  async function onProjectCommandResult(
    device: DeviceRef,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin: "device" | "hub",
  ): Promise<void> {
    // A success ack after an accepted result finds the creation done and changes nothing.
    await fail(device, command.id, failureCode(ok, error, origin), origin === "device" ? "device" : "system");
  }

  return { onProjectCreateResult, onProjectCommandResult };
}
