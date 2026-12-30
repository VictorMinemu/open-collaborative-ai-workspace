import { createHash, randomUUID } from "node:crypto";
import {
  type AuthzDenial,
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  type ContextWindow,
  type ControlDenialReason,
  type CreateWorkSessionRequest,
  canonicalJson,
  compatibilityOf,
  type EffortLevel,
  FolderExecution,
  type FolderPreparation,
  POOL_PROVIDER_OF_RUNTIME,
  type PromptReferencePayload,
  type RuntimeId,
  RuntimeInfo,
  type SessionAudienceInput,
  type SessionSettingsPatch,
  slashDisposition,
  UPDATE_FOR_POOL_TEXT,
  WorkCheckoutConflict,
  type WorkLearningInput,
  type WorkSession,
  type WorkSessionDraft,
} from "@ocw/contracts";
import {
  conversationMembers,
  conversations,
  deviceCommands,
  devices,
  projects,
  type Tx,
  tenantOf,
  workLaunchReviews,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { noAccountSentence, previewAccountSources } from "../account-pool";
import { linkWorkPromptAttachments } from "../artifact";
import { type DeviceHub, deviceFacts, loadDeviceAccess } from "../device";
import { AuthzDeniedError, orgResource, type PermissionService } from "../organization";
import {
  admitRemote,
  matchesPromotion,
  type Promotion,
  promoteAdmission,
  recordHostGrant,
  recoverLaunch,
  sessionAdmission,
} from "./admission";
import { bindChatLaunch, consumeChatLaunch, type PreparedChatLaunch, prepareChatLaunch } from "./chat-launch";
import { type AgentControlsLayer, loadControlsContext } from "./context";
import {
  buildRuntimeControls,
  type ControlsContext,
  decideSettings,
  highestAvailableMode,
  requestedSettings,
  storedSettings,
} from "./controls";
import { sessionFacts, sessionResourceOf } from "./facts";
import { assertPromptPublication } from "./file-authority";
import { folderModels, proxyPayerHash } from "./folder-models";
import { excludedPromptOrigin, promptOrigin } from "./growth-feedback";
import { awaitingHandoff, protectLaunch } from "./launch-context";
import { recordLastPermissionMode } from "./preferences";
import { defaultVisibilityOf, isProjectArchived, PROJECT_ARCHIVED_MESSAGE } from "./projects";
import { decidePromptAttachments } from "./prompt-files";
import {
  type PromptOperation,
  promptIdentity,
  promptOperation,
  promptSource,
  recordPromptOperation,
} from "./prompt-identity";
import { publishQueue } from "./queue-order";
import { reserveScratch } from "./scratch";
import type { SessionRow, WorkSessionService } from "./service";
import { RUNTIME_LABEL, settingsDenied } from "./settings-denied";
import { heuristicTitle } from "./title";
import { applyAudience, audienceTarget, checkAudience, projectAccessDenial } from "./visibility";

/**
 * Phase 07.5-05 (D-03, D-04, APPROVE-03, APPROVE-04): the ONE way a Work Zone session is created. `POST
 * /work-sessions` calls it for the signed-in member; a Work Zone proposal's Start (07.5-08) calls it for the deciding
 * member, so a session a bot proposed passes exactly the checks a person's click does (ADR-0012: policy ∩ opt-in ∩
 * cap ∩ grain), runs in that person's name and is never started above `default` without an explicit mode.
 */

/** Why a start was refused. Every one is returned before the first write. */
export type WorkSessionStartCode =
  | "not_allowed"
  | "project_not_found"
  | "device_not_shared"
  | "device_offline"
  | "runtime_unavailable"
  | "settings_denied"
  | "prompt_not_allowed"
  | "not_in_project"
  | "audience_outside_project"
  | "team_not_assigned"
  | "no_account"
  | "project_archived";

export type WorkSessionStartFailure =
  | {
      ok: false;
      /** `work_session.create` (Work Zone module deny included) or `device.use` refused: the resolver's denial. */
      code: "not_allowed" | "device_not_shared";
      message: string;
      denial: AuthzDenial;
    }
  | {
      ok: false;
      code: "project_not_found";
      message: string;
      /** The project exists but is on another device than the one asked for. */
      reason?: "other_device";
    }
  | {
      ok: false;
      /** D-13: the repository is in a team project the actor has no access to (the resolver's denial). */
      code: "not_in_project";
      message: string;
      denial: AuthzDenial;
    }
  | {
      ok: false;
      /** D-04: the asked audience reaches beyond the project (the offending entry ids, never names). */
      code: "audience_outside_project" | "team_not_assigned";
      message: string;
      ids: string[];
    }
  | {
      ok: false;
      /** 07.18 `no_account` (PD-16): no pool account can serve and the device's own login may not (fallback off or not signed in). */
      code: "device_offline" | "runtime_unavailable" | "prompt_not_allowed" | "no_account";
      message: string;
    }
  | {
      ok: false;
      /** Phase 07.22 (D-17): the repository's team project is archived: no new session until it is restored. */
      code: "project_archived";
      message: string;
    }
  | { ok: false; code: "settings_denied"; message: string; field: string; reason: ControlDenialReason };

export type WorkSessionStartResult = { ok: true; session: WorkSession } | WorkSessionStartFailure;

/** Only a bot's own start translates the launch conflict: it cannot ask the owner by itself, and gets its refusal. */
export async function startIfAdmitted(run: () => Promise<WorkSessionStartResult>) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 409 && err.code === "host_consent_required")
      return { ok: false, code: "host_consent_required" } as const;
    throw err;
  }
}

/** The member the session is created for (the signed-in user, or the person who pressed Start). */
export interface WorkSessionActor {
  userId: string;
  organizationId: string;
  /** Only the consumed HTTP binding or its authenticated promotion may set this. */
  verifiedOriginDeviceId?: string | null;
  /** The member's client (web, desktop, mobile) for the audit rows; null when unknown. */
  clientKind: string | null;
}

export interface WorkSessionStartDeps {
  core: Core;
  perms: PermissionService;
  svc: WorkSessionService;
  hub: DeviceHub;
}

/** `CreateWorkSessionRequest` before defaults: a proposal passes only projectId, deviceId, runtime and prompt. */
export type WorkSessionStartInput = Extract<CreateWorkSessionRequest, { projectId: string }>;

export interface WorkSessionStartOptions {
  /** Created only under the locked requester continuation. */
  promotion?: Promotion;
  /** Server-only, after the authorized service staged this immutable image.
   * The public start schema and every bot constructor omit this reservation. */
  folder?: {
    generation: FolderPreparation;
    projectId: string;
    runtime: RuntimeId;
    model: string;
    payerHash: string;
  };
  /** The bot whose proposal this start comes from: marks the first prompt and the creation audit. */
  proposedByAgentId?: string;
  /** The approval that started it (audit only). */
  approvalId?: string;
  /**
   * 07.16 PD-03, PD-07: a bot's start in its sponsor's tenant transaction (the actor is the sponsor). Its caps join the
   * one controls context (`bot_profile` refusals); the session and its first prompt are recorded as the bot's
   * (`started_by_agent_id`, `author_agent_id`); a tainted layer sets `tainted_at` (D-08). Absent on every human path.
   */
  agent?: { layer: AgentControlsLayer };
  /**
   * 07.16 D-18, PD-15: a person started a proposal a bot made after reading outside content. Only the first prompt is
   * marked tainted; the session is the person's and is not tainted.
   */
  firstPromptTainted?: boolean;
  /** ADR-0158: the session whose agent asked for this one, as the author of its running turn (the actor). */
  parentSessionId?: string;
  /**
   * ADR-0186, server-only: the session looks into the project and answers once. Claude Code in `plan`, seen by its owner
   * alone, with no grant and no writer lease; `input` names no setting.
   */
  readOnly?: true;
}

/** What a member is told when `device.use` refuses a device for a new session. */
export function deviceUnusableMessage(denial: AuthzDenial, deviceName: string): string {
  return denial.reason === "device_revoked"
    ? `${deviceName} was revoked. Pair it again to use it.`
    : "This device is not shared with you. Ask its owner to share it.";
}

/**
 * D-13: a prompt that starts with a settings or refused slash command never enters the queue (it goes through `POST
 * /work-sessions/:id/commands`). Checked on the trimmed prompt (P-08): leading spaces or newlines never hide one.
 */
export function isSessionCommand(prompt: string, runtime: RuntimeId): boolean {
  const disposition = slashDisposition(prompt.trim(), runtime);
  return disposition?.kind === "settings" || disposition?.kind === "refused";
}

export const SLASH_COMMAND_MESSAGE = "Send slash commands from the composer";

/** D-13: what a member is told when a repository's team project does not include them. */
export const NOT_IN_PROJECT_MESSAGE =
  "This repository belongs to a team project you are not in. Ask one of its leads to add you.";

/** A choice belongs to one authenticated user, pending start, project and negotiated connection.
 * The opaque digest is a compare-and-set handle, never an authorization credential. */
export async function checkoutOffer(
  tx: Tx,
  { perms, hub, svc }: WorkSessionStartDeps,
  actor: WorkSessionActor,
  s: SessionRow,
): Promise<WorkCheckoutConflict | null> {
  const marker = s.checkoutConflict;
  if (
    !marker ||
    s.status !== "provisioning" ||
    s.createdBy !== actor.userId ||
    s.organizationId !== actor.organizationId ||
    tenantOf(tx).userId !== actor.userId ||
    s.folderPreparationId ||
    s.worktree ||
    s.startedByAgentId ||
    s.checkoutAdmission ||
    s.runtimeSessionId ||
    s.mcpBound
  )
    return null;
  const link = hub.checkoutConnection(s.deviceId);
  if (!link || !(await link.check(tx))) return null;
  const [row] = await tx
    .select({ p: projects, d: devices })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(and(eq(projects.id, s.projectId), eq(projects.deviceId, s.deviceId)));
  if (
    !row ||
    row.p.removedAt ||
    row.p.folderPreparationId ||
    row.p.kind !== "folder" ||
    row.d.status !== "online" ||
    row.d.currentConnectionId !== link.binding.connectionId
  )
    return null;

  const [failed] = await tx
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.id, marker.startCommandId),
        eq(deviceCommands.workSessionId, s.id),
        eq(deviceCommands.deviceId, s.deviceId),
        eq(deviceCommands.kind, "session.start"),
        eq(deviceCommands.status, "failed"),
        eq(deviceCommands.error, "checkout_busy"),
      ),
    );
  if (
    !failed ||
    failed.payload.checkoutProjectId !== s.projectId ||
    failed.payload.projectLocalId !== row.p.localId ||
    failed.payload.runtime !== s.runtime ||
    failed.payload.worktree ||
    failed.payload.resumeRuntimeSessionId
  )
    return null;
  if (!(await svc.isPersonalCheckout(tx, s))) return null;
  const target = await audienceTarget(tx, s.projectId);
  if (
    !target ||
    (target.unit &&
      ((await projectAccessDenial(tx, perms, actor.userId, target.unit)) ||
        (await isProjectArchived(tx, target.unit.id))))
  )
    return null;
  const runtime = z
    .array(RuntimeInfo)
    .catch([])
    .parse(row.d.runtimeInfo)
    .find((r) => r.id === s.runtime);
  if (
    !runtime?.installed ||
    runtime.unavailable ||
    (!runtime.loggedIn && !s.poolAccountId) ||
    compatibilityOf(hub.runtimeManifest, s.runtime, runtime.version) === "broken"
  )
    return null;
  const control = await loadControlsContext(tx, perms, {
    userId: actor.userId,
    deviceId: s.deviceId,
    runtime: s.runtime,
    projectId: s.projectId,
    inSession: false,
  });
  if (
    !control ||
    !buildRuntimeControls(s.runtime, control.ctx, s.model).permissionModes.some(
      (m) => m.value === s.permissionMode && m.available,
    )
  )
    return null;
  const settings = requestedSettings(s);
  const decision = decideSettings(
    { model: s.model, permissionMode: "default", effort: null, fastMode: false, contextWindow: null },
    settings,
    s.runtime,
    control.ctx,
  );
  if (!decision.ok || decision.adjusted.length) return null;

  const facts = await sessionFacts(tx, actor.userId, s);
  const resolver = await perms.usersDecider(tx, [actor.userId]);
  const allowed = (
    grain: "work_session.read" | "work_session.prompt" | "work_session.create" | "device.use",
    resource: typeof facts,
  ) => resolver.allowed([actor.userId], grain, () => resource).length === 1;
  if (
    !allowed("work_session.read", facts) ||
    !allowed("work_session.prompt", facts) ||
    !allowed("work_session.create", orgResource()) ||
    !allowed("device.use", control.facts) ||
    !link.current()
  )
    return null;
  const attemptId = createHash("sha256")
    .update(
      JSON.stringify([
        "ocw/checkout/1",
        s.organizationId,
        s.id,
        s.createdBy,
        s.deviceId,
        s.projectId,
        row.p.localId,
        s.runtime,
        settings,
        marker.startCommandId,
        link.binding.generation,
        link.binding.connectionId,
      ]),
    )
    .digest("hex");
  return WorkCheckoutConflict.parse({
    attemptId,
    choices: row.p.git === false ? ["retry", "cancel"] : marker.choices,
  });
}

// ---------------------------------------------------------------- start

/** Continue only from a committed decision or an exact requester replay. */
export function releaseAdmission(
  db: Core["db"],
  deps: WorkSessionStartDeps,
  target: Parameters<typeof promoteAdmission>[2],
) {
  return promoteAdmission(db, deps, target, (tx, actor, input, promotion, proposal) =>
    createWorkSession(tx, deps, actor, input, { ...proposal, promotion }),
  );
}

export type HttpStartResult =
  | WorkSessionStartResult
  | { ok: true; draft: WorkSessionDraft }
  | { ok: false; code: "launch_unavailable" };

// The HTTP route and a person's Start on a proposal (ADR-0154) understand a private receipt. Other internal
// callers either start synchronously or throw a conflict that aborts the enclosing agent transaction.
export function createWorkSession(
  tx: Tx,
  deps: WorkSessionStartDeps,
  actor: WorkSessionActor,
  input: CreateWorkSessionRequest,
  opts: WorkSessionStartOptions & { allowDraft: true },
): Promise<HttpStartResult>;
export function createWorkSession(
  tx: Tx,
  deps: WorkSessionStartDeps,
  actor: WorkSessionActor,
  input: CreateWorkSessionRequest,
  opts?: WorkSessionStartOptions,
): Promise<WorkSessionStartResult>;
export async function createWorkSession(
  tx: Tx,
  deps: WorkSessionStartDeps,
  actor: WorkSessionActor,
  request: CreateWorkSessionRequest,
  opts: WorkSessionStartOptions & { allowDraft?: true } = {},
): Promise<HttpStartResult> {
  const { core, perms, svc, hub } = deps;
  // The transaction is the actor's own: RLS and every audit row default to its tenant context.
  const ctxOfTx = tenantOf(tx);
  if (ctxOfTx.organizationId !== actor.organizationId || ctxOfTx.userId !== actor.userId) {
    throw new Error("createWorkSession must run in the actor's tenant transaction");
  }
  let launch: PreparedChatLaunch | undefined;
  let input: Exclude<CreateWorkSessionRequest, { origin: unknown }>;
  if (request.origin) {
    if (
      (!opts.allowDraft && !opts.promotion) ||
      opts.agent ||
      opts.proposedByAgentId ||
      opts.folder ||
      opts.approvalId
    )
      throw notFound();
    const prepared = await prepareChatLaunch(deps, tx, actor, request, opts.promotion);
    if (!prepared) {
      if (opts.promotion) throw notFound();
      return { ok: false, code: "launch_unavailable" };
    }
    if ("draft" in prepared) return { ok: true, draft: prepared.draft };
    if ("session" in prepared) return { ok: true, session: prepared.session };
    launch = prepared;
    input = prepared.input;
  } else {
    input = request;
    if (opts.allowDraft && input.operationId) {
      const prior = await recoverLaunch(tx, deps, input);
      if (prior) return prior;
      // recoverLaunch holds the same operation lock as review creation. A
      // plain or scratch request may not detach a reserved review from Chat.
      const [reserved] = await tx
        .select({ id: workLaunchReviews.id })
        .from(workLaunchReviews)
        .where(
          and(
            eq(workLaunchReviews.organizationId, actor.organizationId),
            eq(workLaunchReviews.requesterId, actor.userId),
            eq(workLaunchReviews.operationId, input.operationId),
          ),
        );
      if (reserved)
        throw conflict("The operation was already used for a different request.", "prompt_operation_changed");
    }
  }
  const principal = { kind: "user" as const, userId: actor.userId };
  const runtimeId = input.runtime ?? "claude-code";
  const prompt = input.prompt?.trim();
  const handoff = launch?.review.tainted ? launch.review : undefined;

  const create = await perms.decide(tx, principal, "work_session.create", orgResource());
  if (!create.allowed) {
    const denial = create.denial ?? {
      permission: "work_session.create" as const,
      layer: "role" as const,
      reason: "missing_permission" as const,
    };
    return { ok: false, code: "not_allowed", message: new AuthzDeniedError(denial).message, denial };
  }
  if (prompt !== undefined && (prompt === "" || isSessionCommand(prompt, runtimeId))) {
    return { ok: false, code: "prompt_not_allowed", message: SLASH_COMMAND_MESSAGE };
  }
  if (
    opts.readOnly &&
    (request.origin ||
      input.scratch ||
      input.worktree ||
      opts.agent ||
      opts.folder ||
      opts.approvalId ||
      opts.promotion ||
      !prompt ||
      runtimeId !== "claude-code" ||
      input.permissionMode !== "plan" ||
      input.visibility?.kind !== "owner")
  )
    throw new Error("a read-only session is a plan of its own");
  if (input.scratch && (opts.agent || opts.proposedByAgentId || opts.approvalId))
    return { ok: false, code: "project_not_found", message: "Project not found" };
  // Resolve a first instruction before scratch allocation, host selection, pool
  // rotation, title generation or publication. A promotion retains the original
  // input, not the defaults resolved by the approver's continuation.
  const { operation, prior } = await promptOperation(tx, core, actor, {
    verb: "start",
    targetId: input.scratch ? input.scratch.deviceId : input.projectId,
    operationId: opts.promotion?.operationId ?? opts.approvalId ?? input.operationId,
    authorAgentId: opts.agent?.layer.agentId,
    payload: {
      input: opts.promotion?.original ?? request,
      proposedBy: opts.proposedByAgentId ?? null,
      approvalId: opts.approvalId ?? null,
      tainted: !!handoff || opts.agent?.layer.tainted === true || opts.firstPromptTainted === true,
    },
  });
  if (prior) {
    if (launch) throw notFound();
    const existing = await svc.lock(tx, prior.workSessionId);
    if (
      !existing ||
      !(
        await svc.promptPermission(
          tx,
          existing,
          actor.userId,
          opts.agent?.layer.agentId,
          "work_session.prompt",
        )
      ).allowed
    )
      throw notFound("Session not found");
    if ((await sessionAdmission(tx, perms, existing, actor.userId)) !== "allowed")
      throw conflict("The host must authorize this session.", "host_admission_required");
    const session = await svc.session(tx, existing.id);
    if (!session) throw notFound("Session not found");
    return { ok: true, session };
  }
  const projectId = input.scratch
    ? await reserveScratch(tx, perms, actor, input.scratch.deviceId)
    : input.projectId;
  const ordinary =
    !input.worktree &&
    !input.scratch &&
    !opts.agent &&
    !opts.folder &&
    // A person's Start on a proposal names both (ADR-0154), and it is as much theirs as any other start.
    !opts.proposedByAgentId === !opts.approvalId &&
    !opts.readOnly;
  const projectQuery = tx
    .select({ p: projects, d: devices })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(eq(projects.id, projectId));
  // Serialize ordinary in-place starts on the stable project, before reading any competing session.
  const [row] = await (ordinary ? projectQuery.for("update", { of: projects }) : projectQuery);
  if (!row || row.p.removedAt || (row.p.kind === "scratch") !== !!input.scratch)
    return { ok: false, code: "project_not_found", message: "Project not found" };
  const { p, d } = row;
  const reservation = opts.folder;
  if (p.folderPreparationId !== null || reservation) {
    if (
      !reservation ||
      p.folderPreparationId !== reservation.generation.preparationId ||
      reservation.projectId !== p.id ||
      reservation.generation.organizationId !== actor.organizationId ||
      reservation.generation.ownerId !== actor.userId ||
      reservation.generation.serviceDeviceId !== d.id ||
      reservation.runtime !== runtimeId ||
      reservation.model !== input.model ||
      input.visibility?.kind !== "owner" ||
      opts.agent ||
      opts.approvalId ||
      opts.proposedByAgentId ||
      input.prompt !== undefined ||
      input.worktree ||
      (input.permissionMode !== undefined && input.permissionMode !== "default") ||
      input.fastMode ||
      input.effort ||
      input.contextWindow ||
      d.hostKind !== "service" ||
      !d.isolatedServer ||
      d.modelProxyVersion !== 1 ||
      d.accountPoolVersion !== 1
    ) {
      return { ok: false, code: "project_not_found", message: "Project not found" };
    }
  }
  if (input.deviceId && input.deviceId !== d.id) {
    return {
      ok: false,
      code: "project_not_found",
      message: "The project belongs to another device",
      reason: "other_device",
    };
  }
  // Device layer: own, shared or granted (device_not_shared), never revoked (device_revoked).
  const access = (await loadDeviceAccess(tx, actor.userId)).onProject(p.id);
  const use = await perms.decide(tx, principal, "device.use", deviceFacts(d, actor.userId, access));
  if (!use.allowed) {
    const denial = use.denial ?? {
      permission: "device.use" as const,
      layer: "role" as const,
      reason: "missing_permission" as const,
    };
    return { ok: false, code: "device_not_shared", message: deviceUnusableMessage(denial, d.name), denial };
  }
  // D-13 (P-12): a repository linked to a team project also needs project access.
  const target = await audienceTarget(tx, p.id, reservation?.generation.preparationId);
  if (!target) return { ok: false, code: "project_not_found", message: "Project not found" };
  if (target.unit) {
    const denial = await projectAccessDenial(tx, perms, actor.userId, target.unit);
    if (denial) return { ok: false, code: "not_in_project", message: NOT_IN_PROJECT_MESSAGE, denial };
    // Phase 07.22 (D-17): an archived project takes no new session, a person's or a bot's (this is the one start
    // path); decided after project access, so only its people learn it is archived, and before any device command.
    if (await isProjectArchived(tx, target.unit.id)) {
      return { ok: false, code: "project_archived", message: PROJECT_ARCHIVED_MESSAGE };
    }
  }
  if (d.status !== "online") {
    return { ok: false, code: "device_offline", message: `${d.name} is offline. Start the desktop app.` };
  }
  const runtime = z
    .array(RuntimeInfo)
    .catch([])
    .parse(d.runtimeInfo)
    .find((r) => r.id === runtimeId);
  if (!runtime?.installed) {
    return {
      ok: false,
      code: "runtime_unavailable",
      message: `${RUNTIME_LABEL[runtimeId]} is not installed on ${d.name}`,
    };
  }
  if (runtime.unavailable)
    return { ok: false, code: "runtime_unavailable", message: CODEX_SANDBOX_UNAVAILABLE_MESSAGE };
  if (opts.readOnly && d.readOnlyVersion === null)
    return {
      ok: false,
      code: "runtime_unavailable",
      message: `Update the Tandem app on ${d.name} so it can look without changing anything.`,
    };
  // 07.11 (D-04, PD-13): a version the manifest marks `broken` refuses; `unsupported` and `unknown` still start.
  if (compatibilityOf(hub.runtimeManifest, runtimeId, runtime.version) === "broken") {
    return {
      ok: false,
      code: "runtime_unavailable",
      message: `${RUNTIME_LABEL[runtimeId]} ${runtime.version} on ${d.name} can't run Work Zone sessions. Ask the device owner to update it.`,
    };
  }
  // The start settings go through the same decision as a change (ADR-0012: full access needs policy ∩
  // opt-in ∩ grain). A person's model keeps today's free choice here (a change inside the session is
  // catalog-checked); a bot's model is decided here (07.16 PD-09, below).
  const loaded = await loadControlsContext(tx, perms, {
    deviceId: d.id,
    runtime: runtimeId,
    userId: actor.userId,
    inSession: false,
    projectId: p.id,
    access,
    ...(opts.agent ? { agent: opts.agent.layer } : {}),
  });
  if (!loaded) return { ok: false, code: "project_not_found", message: "Device not found" };
  const ctx = loaded.ctx;
  // The start mode is always within the creator's intersection: an explicit mode is refused with its reason;
  // the implicit default is lowered to the highest available mode under it (e.g. a grant capped at plan). A
  // proposal never passes a mode, so it starts at `default` or lower, never higher (APPROVE-04).
  let startMode = input.permissionMode ?? "default";
  const startOption = buildRuntimeControls(runtimeId, ctx, input.model ?? null).permissionModes.find(
    (m) => m.value === startMode,
  );
  if (!startOption?.available) {
    const lower =
      input.permissionMode === undefined ? highestAvailableMode(ctx, input.model ?? null, startMode) : null;
    if (!lower) return settingsFailure("permissionMode", startOption?.reason ?? "runtime");
    startMode = lower;
  }
  // 07.16 PD-09: a bot's model is decided like a change (in the device's catalog and in its profile's set); a
  // person's model stays out of the patch (today's free choice). The bot's baseline names no model, so it counts as
  // changed and is checked.
  const botModel = opts.agent !== undefined && input.model !== undefined;
  const startPatch: SessionSettingsPatch = {
    permissionMode: startMode,
    ...(botModel ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
  };
  const baseline = {
    model: opts.agent ? null : (input.model ?? null),
    effort: null,
    contextWindow: null,
    fastMode: false,
    permissionMode: "default" as const,
  };
  const start = decideSettings(baseline, startPatch, runtimeId, ctx);
  if (!start.ok) return settingsFailure(start.field, start.reason);
  if (launch && canonicalJson(start.next) !== canonicalJson(launch.review.settings)) throw notFound();
  // 07.16 code review WR-03: what a bot's session actually runs stays inside its profile's sets, a value left to the
  // runtime included (the catalog's default model, that model's default effort and selectable context window).
  if (opts.agent) {
    const off = botSettingOutside(opts.agent.layer, ctx, runtimeId, start.next);
    if (off) return settingsFailure(off, "bot_profile");
  }
  // D-03, D-04: the asked audience, validated against the project's access, or the project's default (`project` when
  // its switch is on, `owner` when off; a personal repository: `project`). A proposal never passes one.
  const audience: SessionAudienceInput = input.visibility ?? {
    kind: input.scratch ? "owner" : target.unit ? await defaultVisibilityOf(tx, target.unit.id) : "project",
  };
  if (input.visibility) {
    const refused = await checkAudience(tx, target, input.visibility, actor.userId);
    if (refused) return { ok: false, ...refused };
  }

  // Provisioning has no session row yet. Use the validated project and host to
  // decide the creator's first instruction before selecting an account.
  if (prompt) {
    const facts = sessionResourceOf(
      {
        createdBy: actor.userId,
        deviceOwnerUserId: d.ownerUserId,
        deviceRevoked: false,
        unitPath: target.unit?.path ?? [],
        access: ["creator"],
      },
      actor.userId,
    );
    const author = opts.agent
      ? { kind: "agent" as const, agentId: opts.agent.layer.agentId, onBehalfOfUserId: actor.userId }
      : principal;
    const view = await perms.decide(tx, author, "work_session.read", facts, facts);
    const permission = view.allowed
      ? await perms.decide(tx, author, "work_session.prompt", facts, facts)
      : view;
    if (!permission.allowed) {
      const denial = permission.denial ?? {
        permission: "work_session.prompt" as const,
        layer: "role" as const,
        reason: "missing_permission" as const,
      };
      return { ok: false, code: "not_allowed", denial, message: new AuthzDeniedError(denial).message };
    }
  }

  // 07.18 (D-02, D-05, PD-04, PD-07, PD-17): a pool-capable device starts on the account the strategy chooses (sticky
  // for the session); without one the session runs on the device's own login, which must then be signed in. Last of
  // the checks, so a refused start never moved the pool's rotation.
  if (reservation) {
    const current = hub.folderConnection(d.id);
    const allowed = await folderModels(tx, perms, actor.userId, d.id, runtimeId);
    if (
      !current?.proxy ||
      !current.capabilities.service?.runtimes.includes(runtimeId) ||
      !current.current() ||
      allowed?.payerHash !== reservation.payerHash ||
      !allowed.models.includes(reservation.model) ||
      allowed.version !== runtime.version ||
      compatibilityOf(hub.runtimeManifest, runtimeId, runtime.version) !== "supported"
    ) {
      return {
        ok: false,
        code: "runtime_unavailable",
        message: "Review the server and workspace account again.",
      };
    }
  }
  // Scratch and staged folder execution have dedicated service-only admission. A service
  // advertising an ordinary repository receives no such exception.
  const pool = d.accountPoolVersion !== null ? svc.pool : null;
  const remote = d.ownerUserId !== actor.userId && !input.scratch && !reservation;
  if (remote && !pool && !runtime.loggedIn) {
    return {
      ok: false,
      code: "runtime_unavailable",
      message: `${RUNTIME_LABEL[runtimeId]} is not signed in on ${d.name}. Sign in from a terminal first.`,
    };
  }
  const scope = {
    projectId: p.id,
    deviceId: d.id,
    ownerUserId: d.ownerUserId,
    keyGeneration: d.keyGeneration,
    runtime: runtimeId,
    permissionMode: start.next.permissionMode ?? "default",
  };
  const promotion = opts.promotion;
  if (launch?.review.requiresHostConsent && !remote) throw notFound();
  if (promotion && (!remote || !matchesPromotion(tx, promotion, scope)))
    return { ok: false, code: "project_not_found", message: "Project not found" };
  const admission =
    remote && !promotion
      ? await admitRemote(
          tx,
          deps,
          request,
          scope,
          audience,
          opts.allowDraft === true,
          operation.operationId,
          promptSource(tx, actor, opts.agent?.layer.agentId),
          launch
            ? {
                sessionId: launch.review.sessionId,
                createdAt: launch.createdAt,
                expiresAt: launch.review.expiresAt,
              }
            : undefined,
        )
      : null;
  if (admission && "draft" in admission) {
    if (launch && !launch.review.requiresHostConsent) throw notFound();
    return { ok: true, draft: admission.draft };
  }
  if (launch?.review.requiresHostConsent && !promotion) throw notFound();

  const picked = pool
    ? await pool.select(tx, {
        provider: POOL_PROVIDER_OF_RUNTIME[runtimeId],
        deviceId: d.id,
        consumer: "work_zone",
        // 07.18.1 (D-02, D-08): only a device that announced the model proxy may run on a server-held ChatGPT account.
        modelProxy: d.modelProxyVersion !== null,
        ...(reservation ? { proxyOnly: true } : {}),
        now: new Date(),
      })
    : null;
  const poolAccount = picked && "row" in picked ? picked.row : null;
  if (
    reservation &&
    (!poolAccount ||
      proxyPayerHash(poolAccount) !== reservation.payerHash ||
      (poolAccount.kind !== "token" && poolAccount.kind !== "server_chatgpt"))
  ) {
    return { ok: false, code: "no_account", message: "A workspace proxy account is required." };
  }
  // PD-16: no usable account → the device's own login when fallback is on and it is signed in; otherwise refused. A
  // provider with no live account at all keeps today's answer for a device that is not signed in.
  const none = picked && "none" in picked ? picked : null;
  const refusedNoAccount =
    none !== null && (!none.policy.fallbackToDeviceLogin || (!runtime.loggedIn && !none.poolEmpty));
  // 07.18.1 (D-13): a start about to be refused where only an app update would let the pool serve says so, with the
  // same rule `GET /devices` shows (never a second one). It changes only the sentence of a refusal, never whether a
  // start that would run today runs.
  if (!poolAccount && (refusedNoAccount || !runtime.loggedIn) && svc.pool) {
    const preview = await previewAccountSources(tx, { deviceId: d.id, now: new Date() });
    if (preview?.[runtimeId].source === "update_needed") {
      return { ok: false, code: "runtime_unavailable", message: UPDATE_FOR_POOL_TEXT };
    }
  }
  if (none && refusedNoAccount) {
    return { ok: false, code: "no_account", message: noAccountSentence(none.earliestReset) };
  }
  if (!poolAccount && !runtime.loggedIn) {
    return {
      ok: false,
      code: "runtime_unavailable",
      message: `${RUNTIME_LABEL[runtimeId]} is not signed in on ${d.name}. Sign in from a terminal first.`,
    };
  }

  const connection = ordinary ? hub.checkoutConnection(d.id) : null;
  const writer =
    connection && connection.binding.connectionId === d.currentConnectionId && (await connection.check(tx))
      ? await svc.checkoutWriter(tx, p.id, d.id)
      : null;
  if (handoff && writer) throw conflict("This project is already in use.", "launch_unavailable");
  const firstPromptId =
    promotion?.firstPromptId ?? admission?.launch.firstPromptId ?? (handoff ? randomUUID() : undefined);
  if (launch) await consumeChatLaunch(deps, tx, actor, launch.review);
  // ---- no refusal past this line: every write happens below.
  const title = input.title ?? heuristicTitle(prompt) ?? `${p.name} · ${RUNTIME_LABEL[runtimeId]}`;
  const [conv] = await tx
    .insert(conversations)
    .values({
      organizationId: actor.organizationId,
      kind: "work_session",
      name: title,
      visibility: "public",
      createdBy: actor.userId,
    })
    .returning({ id: conversations.id });
  const [s] = await tx
    .insert(workSessions)
    .values({
      organizationId: actor.organizationId,
      ...(promotion ? { id: promotion.sessionId, createdAt: promotion.createdAt } : {}),
      ...(launch ? { id: launch.review.sessionId, createdAt: launch.createdAt } : {}),
      conversationId: conv!.id,
      projectId: p.id,
      folderPreparationId: reservation?.generation.preparationId ?? null,
      deviceId: d.id,
      runtime: runtimeId,
      model: input.model ?? null,
      permissionMode: start.next.permissionMode ?? "default",
      settings: storedSettings(start.next),
      worktree: input.worktree ?? false,
      branch: input.worktree ? null : p.defaultBranch,
      status: "provisioning",
      title,
      // D-19, P-14: a typed title is never replaced; otherwise the first prompt may get an automatic one.
      titleSource: input.title ? "user" : "heuristic",
      createdBy: actor.userId,
      visibility: audience.kind,
      startedByAgentId: opts.agent?.layer.agentId ?? null,
      parentSessionId: opts.parentSessionId ?? null,
      readOnly: opts.readOnly === true,
      poolAccountId: poolAccount?.id ?? null,
      // D-08: sticky from the start; Full access after this needs an isolated server (the context decides it).
      ...(handoff || opts.agent?.layer.tainted ? { taintedAt: sql`now()` } : {}),
    })
    .returning();
  const admissionId = admission
    ? await recordHostGrant(tx, core, s!.id, admission.launch, admission.grant)
    : promotion?.admissionId;
  // The chosen teams or people as grants (the same writer as the visibility PUT).
  if (audience.kind === "teams" || audience.kind === "people") {
    await applyAudience(tx, s!.id, audience, actor.userId);
  }
  if (launch) await bindChatLaunch(core, tx, launch.review);
  if (promotion || launch) {
    // These session-specific facts exist only inside the provisional savepoint.
    const facts = await sessionFacts(tx, actor.userId, s!);
    const decider = await perms.usersDecider(tx, [actor.userId]);
    if (
      !decider.allowed([actor.userId], "work_session.read", () => facts).length ||
      (prompt && !decider.allowed([actor.userId], "work_session.prompt", () => facts).length)
    ) {
      return { ok: false, code: "prompt_not_allowed", message: "This request is no longer permitted." };
    }
  }
  // Participation only, never the audience (ADR-0019).
  await joinConversation(tx, actor, s!);
  if (writer) {
    // A preflight refusal is a real failed start in the same ledger as a device refusal.
    // Never enqueue it or set sentAt. The database binds each marker to this exact failed row.
    const [refused] = await tx
      .insert(deviceCommands)
      .values({
        organizationId: actor.organizationId,
        deviceId: d.id,
        workSessionId: s!.id,
        kind: "session.start",
        status: "failed",
        error: "checkout_busy",
        ackedAt: sql`now()`,
        payload: {
          checkoutProjectId: p.id,
          projectLocalId: p.localId,
          runtime: runtimeId,
          permissionMode: s!.permissionMode,
        },
      })
      .returning({ id: deviceCommands.id });
    await svc.parkCheckout(tx, s!, refused!.id, writer.committed && p.git !== false);
    await core.audit.record(tx, {
      action: "work_session.checkout_busy",
      resourceType: "work_session",
      resourceId: s!.id,
      sessionId: s!.id,
      deviceId: d.id,
      clientKind: actor.clientKind,
      result: "denied",
      metadata: { recoverable: true },
    });
  } else
    await hub.enqueue(tx, {
      deviceId: d.id,
      workSessionId: s!.id,
      kind: input.scratch ? "scratch.create" : "session.start",
      payload: input.scratch
        ? {
            scratchId: p.id,
            // Only this original private start can survive a completed service conversion.
            // The hub never sends its authority to the device.
            scratchAdmission: {
              ownerId: d.ownerUserId,
              generation: d.keyGeneration,
              requesterId: actor.userId,
              runtime: s!.runtime,
              mode: s!.permissionMode,
            },
          }
        : {
            ...(await svc.startPayload(
              tx,
              s!,
              reservation
                ? FolderExecution.parse({ ...reservation.generation, phase: "execution", sessionId: s!.id })
                : undefined,
            )),
            ...(handoff && firstPromptId
              ? { launchContext: protectLaunch(core, s!, handoff, firstPromptId) }
              : {}),
          },
    });
  await core.audit.record(tx, {
    action: "work_session.created",
    resourceType: "work_session",
    resourceId: s!.id,
    sessionId: s!.id,
    deviceId: d.id,
    clientKind: actor.clientKind,
    metadata: {
      projectId: p.id,
      runtime: s!.runtime,
      permissionMode: s!.permissionMode,
      worktree: s!.worktree,
      // The audience kind only, never who is in it (D-04).
      visibility: audience.kind,
      // 07.18 (PD-20): the pool account's id only (null = the device's own login), never its token.
      poolAccountId: poolAccount?.id ?? null,
      ...(launch
        ? {
            reviewId: launch.review.reviewId,
            operationId: launch.review.operationId,
            hostOwnerId: d.ownerUserId,
            admissionId: admissionId ?? null,
            hostGrantId: admission?.grant.id ?? null,
            originDeviceId: launch.review.originDeviceId,
          }
        : {}),
      ...(opts.proposedByAgentId ? { proposedByAgentId: opts.proposedByAgentId } : {}),
      ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
      ...(opts.agent ? { startedByAgentId: opts.agent.layer.agentId } : {}),
      ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
      ...(opts.agent?.layer.tainted ? { tainted: true } : {}),
      ...(opts.readOnly ? { readOnly: true } : {}),
    },
  });
  // 07.13.1.1.3 (D-03): the person's own explicit start is their last used mode. Never a bot's, a proposal's or an
  // automation's start (automations start through the bot path), and never an implicit or lowered mode.
  if (
    input.permissionMode !== undefined &&
    input.rememberMode !== false &&
    !opts.agent &&
    !opts.proposedByAgentId &&
    !opts.approvalId &&
    !opts.readOnly &&
    s!.permissionMode === input.permissionMode
  ) {
    await recordLastPermissionMode(tx, s!.permissionMode);
  }
  if (prompt) {
    await queueWorkPrompt(tx, deps, actor, s!, prompt, [], {
      operation,
      ...(firstPromptId ? { firstPromptId } : {}),
      ...(launch ? { firstPromptTime: launch.createdAt } : {}),
      ...(promotion?.firstPromptId
        ? { firstPromptId: promotion.firstPromptId, firstPromptTime: promotion.createdAt }
        : {}),
      ...(opts.proposedByAgentId ? { proposedByAgentId: opts.proposedByAgentId } : {}),
      ...(opts.parentSessionId ? { sourceSessionId: opts.parentSessionId } : {}),
      ...(opts.agent ? { authorAgentId: opts.agent.layer.agentId } : {}),
      ...(handoff || opts.agent?.layer.tainted === true || opts.firstPromptTainted === true
        ? { tainted: true }
        : {}),
    });
  }
  const dto = await svc.emitSession(tx, s!.id);
  const offer = writer ? await checkoutOffer(tx, deps, actor, s!) : null;
  return { ok: true, session: offer ? { ...dto!, checkoutConflict: offer } : dto! };
}

/**
 * WR-03: the first effective setting of a bot's start outside its profile's sets, or null. The effective model is the
 * one named, else the catalog's default; its effort and context window are the ones named, else the model's defaults
 * (a fixed window, one the runtime offers no choice of, is never checked).
 */
function botSettingOutside(
  layer: AgentControlsLayer,
  ctx: ControlsContext,
  runtime: RuntimeId,
  next: SessionSettingsPatch,
): "model" | "effort" | "contextWindow" | null {
  const catalog = ctx.catalog && ctx.catalog.runtime === runtime ? ctx.catalog : null;
  if (!catalog) return null;
  const model =
    (next.model ? catalog.models.find((m) => m.id === next.model) : undefined) ??
    catalog.models.find((m) => m.isDefault);
  if (!model) return null;
  if (!layer.models.includes(model.id)) return "model";
  const effort = next.effort ?? model.defaultEffort;
  if (model.efforts.length > 0 && effort && !layer.efforts.includes(effort as EffortLevel)) return "effort";
  const window = next.contextWindow ?? model.defaultContextWindow;
  if (model.contextWindows.length > 1 && window && !layer.contextWindows.includes(window as ContextWindow)) {
    return "contextWindow";
  }
  return null;
}

function settingsFailure(field: string, reason: ControlDenialReason): WorkSessionStartFailure {
  return {
    ok: false,
    code: "settings_denied",
    message: settingsDenied(field, reason).message,
    field,
    reason,
  };
}

// ---------------------------------------------------------------- helpers shared with the prompt routes

/** ADR-0186: a session that only looked takes nothing more, whoever asks. */
export const readOnlySession = () =>
  conflict("This session only looked at the project. Start a new one to work on it.", "read_only_session");

/** The member joins the session's conversation (owner when they created the session). */
export async function joinConversation(tx: Tx, actor: WorkSessionActor, s: SessionRow): Promise<void> {
  await tx
    .insert(conversationMembers)
    .values({
      conversationId: s.conversationId,
      organizationId: actor.organizationId,
      memberKind: "user",
      memberId: actor.userId,
      role: s.createdBy === actor.userId ? "owner" : "member",
    })
    .onConflictDoNothing();
}

/**
 * Queue a prompt authored by `actor` at the end of the session's queue (images linked and budget-checked), audit
 * and emit it, and ask for a title on the session's first prompt. `proposedByAgentId` marks a bot's proposal;
 * `authorAgentId` (07.16 D-06) a prompt a bot sent in its sponsor's name (`actor`); never both (the DB check).
 * `tainted` (07.16 D-08, D-18) marks a prompt written after outside content was read.
 */
export async function queueWorkPrompt(
  tx: Tx,
  deps: Pick<WorkSessionStartDeps, "core" | "svc">,
  actor: WorkSessionActor,
  s: SessionRow,
  body: string,
  attachmentIds: readonly string[],
  opts: {
    operation: PromptOperation;
    controlled?: "steer" | "interrupt";
    submission?: "queue" | "immediate";
    firstPromptId?: string;
    hostFileRefs?: Pick<PromptReferencePayload, "checkoutGeneration" | "hostFileRefs">;
    firstPromptTime?: string;
    proposedByAgentId?: string;
    authorAgentId?: string;
    /** ADR-0158: the session whose agent wrote this text. */
    sourceSessionId?: string;
    tainted?: boolean;
    learningInput?: WorkLearningInput;
  },
) {
  const { core, svc } = deps;
  if (s.taintedAt && !opts.firstPromptId && (await awaitingHandoff(tx, s.id)))
    throw conflict("Wait for the reviewed prompt or cancel it first.", "launch_bound");
  const [{ pos } = { pos: 0 }] = await tx
    .select({ pos: max(workPrompts.position) })
    .from(workPrompts)
    .where(eq(workPrompts.workSessionId, s.id));
  if (s.readOnly && pos !== null) throw readOnlySession();
  const origin =
    opts.hostFileRefs ||
    opts.authorAgentId ||
    opts.proposedByAgentId ||
    opts.sourceSessionId ||
    opts.tainted ||
    attachmentIds.length
      ? excludedPromptOrigin
      : await promptOrigin(tx, s, actor.userId, body, opts.learningInput);
  const [p] = await tx
    .insert(workPrompts)
    .values({
      ...origin,
      ...(opts.firstPromptId ? { id: opts.firstPromptId } : {}),
      ...(opts.firstPromptTime ? { createdAt: opts.firstPromptTime } : {}),
      organizationId: actor.organizationId,
      workSessionId: s.id,
      authorUserId: actor.userId,
      ...promptSource(tx, actor, opts.authorAgentId),
      operationId: opts.operation.operationId,
      ...(opts.hostFileRefs
        ? {
            hostFileRefs: {
              checkoutGeneration: opts.hostFileRefs.checkoutGeneration,
              files: opts.hostFileRefs.hostFileRefs,
            },
          }
        : {}),
      executionDeviceId: s.deviceId,
      requestedMode: opts.controlled ?? "queue",
      body,
      position: Number(pos ?? 0) + 1,
      ...(opts.proposedByAgentId ? { proposedByAgentId: opts.proposedByAgentId } : {}),
      ...(opts.authorAgentId ? { authorAgentId: opts.authorAgentId } : {}),
      ...(opts.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
      ...(opts.tainted ? { tainted: true } : {}),
    })
    .returning();
  await recordPromptOperation(tx, opts.operation, s.id, p!.id);
  // 07.13.1.1.2 (D-03, review IN-07): a settled session is reopened when this prompt is first DISPATCHED
  // (`tryDispatch`), not here: a prompt the arbiter refuses (a bot without a profile, a mode or access lost) or that is
  // cancelled while queued did no work and leaves the settle standing. While it waits, its `queuedCount` already shows
  // the session as active in every sidebar (work in progress wins, D-02).
  // 06.1 (P-05): the sender's own ready files of this session's conversation, or one uniform 409 (the whole
  // transaction rolls back: nothing is queued, sent or audited).
  const linked = await linkWorkPromptAttachments(tx, {
    conversationId: s.conversationId,
    workPromptId: p!.id,
    uploaderId: actor.userId,
    ids: [...attachmentIds],
  });
  // ADR-0045: images the model reads go inline, each fitting 2 MiB as sent (WZ-IMG-02, from the sizes recorded at
  // upload: no storage call while the session row is locked); every other file goes into the working tree, which the
  // device must support, under the deny list and the per-file limit. Any refusal rolls the transaction back.
  // The artifact module first verifies and locks the exact sources. A lost share right rolls back the links.
  await assertPromptPublication(tx, actor.userId, s.id, attachmentIds);
  const plan = await decidePromptAttachments(tx, s, linked, svc.promptFileCeiling());
  const images = plan.inline;
  await core.audit.record(tx, {
    action: "work_prompt.queued",
    resourceType: "work_prompt",
    resourceId: p!.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    clientKind: p!.clientKind,
    ...(opts.authorAgentId ? { agentId: opts.authorAgentId } : {}),
    metadata: {
      ...promptIdentity(p!),
      ...(origin.learningSkillVersionId
        ? { appliedBundleId: s.skillBundleAppliedId, skillVersionId: origin.learningSkillVersionId }
        : {}),
      ...(opts.submission ? { submission: opts.submission } : {}),
      length: body.length,
      ...(opts.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
      ...(opts.tainted ? { tainted: true } : {}),
      // Ids and counts only, never bytes or names (D-03, ADR-0045).
      ...(linked.length > 0 ? { attachmentIds: linked.map((a) => a.id) } : {}),
      ...(images.length > 0 ? { imageCount: images.length } : {}),
      ...(plan.files.length > 0 ? { fileCount: plan.files.length } : {}),
    },
  });
  // A direct control is inserted and placed or dispatched in one transaction.
  // Publish only the final queue revision, never an intermediate tail position.
  if (!opts.controlled) await publishQueue(tx, svc, s, [p!]);
  // D-18, P-18: the session's first prompt (not a slash command) asks its device for a short title, unless a
  // user typed one. At most once: later prompts never ask.
  if (
    !opts.hostFileRefs &&
    pos === null &&
    s.titleSource === "heuristic" &&
    !slashDisposition(body, s.runtime)
  ) {
    await svc.requestTitle(tx, s, body, actor.clientKind);
  }
  return p!;
}
