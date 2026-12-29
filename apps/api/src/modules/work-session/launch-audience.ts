import { createHash } from "node:crypto";
import {
  canonicalJson,
  compatibilityOf,
  WORK_SESSION_GRAINS as G,
  isAiWorkLaunchSource,
  RuntimeInfo,
  runtimeAccountState,
  runtimeCanStart,
  type SessionAudienceInput,
  WorkLaunchDraft,
  workLaunchPrompt,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { previewAccountSources } from "../account-pool";
import { resolveAiWorkOrigin } from "../ai-chat";
import { resolveWorkOrigin } from "../chat";
import { type DeviceHub, deviceFacts, loadDeviceAccess } from "../device";
import {
  consentRoster,
  createPermissionService,
  memberDirectory,
  orgResource,
  type PermissionService,
} from "../organization";
import { currentWorkHostGrant } from "./admission";
import { loadControlsContext } from "./context";
import { buildRuntimeControls, decideSettings } from "./controls";
import { sessionFactsForUsers } from "./facts";
import { isProjectArchived } from "./projects";
import { audienceTarget, checkAudience, projectAccessDenial, readers, withDraft } from "./visibility";

type Deps = { core: Core; deviceHub: DeviceHub };
type Delivery = {
  sessionId: string;
  promptId: string;
  operationId: string;
  grant: { id: string; revision: number } | null;
};
const unavailable = () => conflict("Review the destination again.", "launch_unavailable");

async function destination(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  hub: DeviceHub,
  userId: string,
  input: WorkLaunchDraft,
  delivery?: Delivery,
) {
  const target = await audienceTarget(tx, input.projectId);
  if (!target || target.removed || target.scratch || target.device.id !== input.deviceId) throw notFound();
  const d = target.device;
  const principal = { kind: "user" as const, userId };
  const access = (await loadDeviceAccess(tx, userId)).onProject(input.projectId);
  if (!(await perms.decide(tx, principal, "device.use", deviceFacts(d, userId, access))).allowed)
    throw notFound();
  if (!(await perms.decide(tx, principal, "work_session.create", orgResource())).allowed) throw forbidden();
  if (target.unit) {
    if (await projectAccessDenial(tx, perms, userId, target.unit)) throw notFound();
    if (await isProjectArchived(tx, target.unit.id)) throw unavailable();
  }
  if (
    d.revokedAt ||
    d.identityState !== "bound" ||
    d.status !== "online" ||
    !d.currentConnectionId ||
    !hub.isConnectedHere(d.id, { connectionId: d.currentConnectionId, generation: d.keyGeneration })
  )
    throw unavailable();
  const runtime = z
    .array(RuntimeInfo)
    .catch([])
    .parse(d.runtimeInfo)
    .find((r) => r.id === input.runtime);
  if (
    !runtime?.installed ||
    runtime.unavailable ||
    compatibilityOf(hub.runtimeManifest, input.runtime, runtime.version) === "broken"
  )
    throw unavailable();
  // Reuse the picker's read-only decision. Only activation selects an account.
  const sources = await previewAccountSources(tx, { deviceId: d.id, now: new Date() });
  if (!sources || !runtimeCanStart(runtimeAccountState(runtime, sources[input.runtime]))) throw unavailable();
  const loaded = await loadControlsContext(tx, perms, {
    deviceId: d.id,
    userId,
    runtime: input.runtime,
    inSession: false,
    projectId: input.projectId,
    access,
  });
  const ctx = loaded?.ctx;
  if (!ctx?.catalog || ctx.catalog.runtimeVersion !== runtime.version) throw unavailable();
  const controls = buildRuntimeControls(input.runtime, ctx, input.settings.model);
  if (
    !controls.models.some((m) => m.id === input.settings.model && m.available) ||
    !controls.permissionModes.some((m) => m.value === input.settings.permissionMode && m.available)
  )
    throw unavailable();
  const decision = decideSettings(
    { model: null, effort: null, contextWindow: null, fastMode: false, permissionMode: "default" },
    input.settings,
    input.runtime,
    ctx,
  );
  if (!decision.ok) throw unavailable();
  const remote = userId !== d.ownerUserId;
  // The system transaction uses the exact live grant returned by
  // work_command_admission. work_host_authority is requester-only.
  const grant = delivery
    ? delivery.grant
    : remote
      ? await currentWorkHostGrant(
          tx,
          { core, perms },
          {
            projectId: target.projectId,
            deviceId: d.id,
            ownerUserId: d.ownerUserId,
            keyGeneration: d.keyGeneration,
            runtime: input.runtime,
            permissionMode: input.settings.permissionMode,
          },
        )
      : null;
  return {
    target,
    settings: decision.next,
    requiresHostConsent: remote && !grant,
    binding: {
      connectionId: d.currentConnectionId,
      generation: d.keyGeneration,
      unit: target.unit?.id ?? null,
      version: runtime.version,
      grant: grant ? { id: grant.id, revision: grant.revision } : null,
    },
  };
}

/** A review does not publish a message, create a session or call a model.
 * The preview uses the same SQL audience and permissions as a saved session. */
export async function reviewLaunchAudience(
  { core, deviceHub }: Deps,
  tx: Tx,
  raw: unknown,
  delivery?: Delivery,
) {
  const { organizationId, userId: actor } = tenantOf(tx);
  const parsed = WorkLaunchDraft.safeParse(raw);
  if (!parsed.success) throw badRequest("Review the task, destination and readers.");
  const input = parsed.data;
  if (
    delivery
      ? actor !== null || !isAiWorkLaunchSource(input.source) || input.operationId !== delivery.operationId
      : !actor
  )
    throw notFound();
  const resolveOrigin = () =>
    isAiWorkLaunchSource(input.source)
      ? resolveAiWorkOrigin(core, tx, input.source, { kind: "handoff" }, delivery)
      : resolveWorkOrigin(core, tx, input.source, { kind: "post" });
  const origin = await resolveOrigin();
  const handoff = "participants" in origin ? origin : null;
  const userId = actor ?? handoff?.participants.find((r) => r.access === "owner")?.userId;
  if (!userId) throw notFound();
  const members = new Map(handoff?.participants.map((p) => [p.userId, p] as const));
  const summary = handoff ? (input.summary ?? handoff.summary) : null;
  if (handoff && !summary) throw unavailable();
  const prompt = checkedPrompt(input.task, summary);
  const perms = createPermissionService(core);
  const { target, settings, requiresHostConsent, binding } = await destination(
    tx,
    core,
    perms,
    deviceHub,
    userId,
    input,
    delivery,
  );
  const hostId = target.device.ownerUserId;
  const ids = [...input.readerIds].sort();
  if (!hostId || !ids.includes(userId) || !ids.includes(hostId)) throw unavailable();
  const roster = await consentRoster(tx, ids);
  if (!roster.present || (handoff && ids.some((id) => !members.has(id)))) throw unavailable();
  const guests = ids.filter((id) => id !== userId && id !== hostId);
  const visibility: SessionAudienceInput = guests.length
    ? { kind: "people", userIds: guests }
    : { kind: "owner" };
  if (await checkAudience(tx, target, visibility, userId)) throw unavailable();
  const inspect = async (sp: Tx, draft: Parameters<typeof readers>[2]) => {
    const actual = await readers(sp, perms, draft);
    const byId = new Map(actual.map((row) => [row.userId, row]));
    if (actual.length !== ids.length || ids.some((id) => !byId.has(id))) throw unavailable();
    // work_session_viewers deliberately omits role-only administrators. Evaluate
    // the exception separately against current grants before releasing any text.
    const candidates = [...new Set([...ids, ...roster.admins])];
    const facts = await sessionFactsForUsers(sp, draft, candidates);
    const decider = await perms.usersDecider(sp, candidates);
    const admins = decider.allowed(roster.admins, G.VIEW, (id) => facts.get(id)!);
    if (admins.some((id) => !ids.includes(id))) throw unavailable();
    const template = (id: string) =>
      id === userId
        ? ("owner" as const)
        : members.get(id)?.access === "view"
          ? ("viewer" as const)
          : ("collaborator" as const);
    // Source permissions are a ceiling. No assignment grants an action that
    // the organization, user, team or project withholds at the destination.
    const rights = new Map(ids.map((id) => [id, new Set<(typeof G)[keyof typeof G]>()]));
    for (const permission of Object.values(G)) {
      const eligible = ids.filter((id) => !handoff || id === userId || chatActions.has(permission));
      const permitted = decider.allowed(eligible, permission, (id) => ({
        ...facts.get(id)!,
        sessionTemplate: template(id),
      }));
      for (const id of permitted) rights.get(id)!.add(permission);
    }
    if (!rights.get(userId)?.has(G.PROMPT)) throw forbidden();
    // A draft has no file. Freeze only a ceiling for future, independently
    // authorized downloads. An AI handoff never extends it to other readers.
    for (const id of handoff ? [userId] : ids) {
      const resource = facts.get(id);
      const permitted = rights.get(id);
      if (
        resource &&
        permitted?.has(G.FILES_VIEW) &&
        decider.reviewLaunchDownload(id, { ...resource, sessionTemplate: template(id) })
      )
        permitted.add(G.FILES_DOWNLOAD);
    }
    const dir = await memberDirectory(sp);
    return ids.map((id) => {
      const person = dir.get(id),
        permissions = rights.get(id);
      if (!person || !permissions?.has(G.VIEW)) throw unavailable();
      return {
        userId: id,
        displayName: person.displayName,
        reason: byId.get(id)!.reason,
        creator: id === userId,
        host: id === hostId,
        administrator: admins.includes(id),
        sourceAccess: members.get(id)?.access ?? null,
        template: template(id),
        permissions: [...permissions],
      };
    });
  };
  const projected = delivery
    ? await inspect(tx, { id: delivery.sessionId, createdBy: userId, deviceId: input.deviceId })
    : await withDraft(tx, target, userId, visibility, inspect);
  const omitted = handoff?.participants.filter((p) => !ids.includes(p.userId)) ?? [];
  const review = {
    operationId: input.operationId,
    source: origin.source,
    projectId: input.projectId,
    deviceId: input.deviceId,
    runtime: input.runtime,
    settings,
    task: input.task,
    visibility,
    readers: projected,
    adminAccess: true,
    requiresHostConsent,
    summary,
    attribution: handoff?.attribution ?? [],
    tainted: !!handoff,
    omitted,
  };
  const fingerprint = createHash("sha256")
    .update(
      canonicalJson({
        version: 1,
        organizationId,
        userId,
        review,
        prompt,
        originRevision: origin.revision,
        binding,
        admins: roster.admins,
      }),
    )
    .digest("hex");
  // A grant may have changed while the provisional destination readers were
  // being resolved. Never release the earlier text or silently recalculate a
  // different set of readers. Confirmation repeats the same checks.
  const latest = await resolveOrigin();
  if (latest.revision !== origin.revision || !deviceHub.isConnectedHere(input.deviceId, binding))
    throw unavailable();
  // This proof can be checked before opening the protected task and quotation.
  // The review fingerprint separately authenticates both texts.
  const authority = createHash("sha256")
    .update(
      canonicalJson({
        organizationId,
        userId,
        operationId: input.operationId,
        source: origin.source,
        originRevision: origin.revision,
        binding,
        admins: roster.admins,
        readers: projected,
        projectId: input.projectId,
        deviceId: input.deviceId,
        runtime: input.runtime,
        settings,
        visibility,
      }),
    )
    .digest("hex");
  return {
    ...review,
    fingerprint,
    authority,
    sourceRevision: origin.revision,
    hostGeneration: binding.generation,
  };
}

const chatActions = new Set<string>([G.VIEW, G.COMMENT, G.PROMPT, G.STEER, G.QUEUE]);
function checkedPrompt(task: string, summary: string | null) {
  try {
    return workLaunchPrompt(task, summary);
  } catch {
    throw badRequest("Review the task and quoted context.");
  }
}
