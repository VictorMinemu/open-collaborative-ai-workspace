import {
  type AgentChannelWorkProjectCreate,
  type AgentChannelWorkProjectResponse,
  type AgentChannelWorkProjectTargetsResponse,
  type AgentChannelWorkProjectUpdate,
  detectSensitive,
  WORK_PROJECT_DAILY_LIMITS,
  WorkProjectCreationRequest,
} from "@ocw/contracts";
import {
  agents,
  type agentTurns,
  approvalRequests,
  devices,
  messages,
  orgUnits,
  type Tx,
  tenantOf,
  withSavepoint,
  workProjectCreations,
  workProjectProposals,
} from "@ocw/db";
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { type ApprovalKind, type ApprovalRow, type ApprovalService, wholeOnCard } from "../approval";
import { orgResource, unitResource } from "../organization";
import {
  composeWorkProjectCard,
  ProjectAction,
  projectCardViews,
  updateWorkProjectCard,
} from "./project-card";
import { projectUpdateTarget } from "./projects";
import {
  checkWorkProject,
  createWorkProject,
  creationGaps,
  creationTargets,
  type WorkProjectCreationDeps,
} from "./projects-create";
import type { WorkSessionStartFn } from "./proposals";
import type { WorkSessionService } from "./service";
import { isSessionCommand } from "./start";

type Turn = typeof agentTurns.$inferSelect;
type Input = AgentChannelWorkProjectCreate | AgentChannelWorkProjectUpdate;
type Deps = WorkProjectCreationDeps & {
  core: Core;
  approvals: ApprovalService;
  service: Pick<WorkSessionService, "onAccessChanged">;
};
export interface ProjectToolService {
  targets(tx: Tx, userId: string): Promise<AgentChannelWorkProjectTargetsResponse>;
  propose(tx: Tx, turn: Turn, input: Input): Promise<AgentChannelWorkProjectResponse>;
}
const actor = (tx: Tx, userId: string) => ({
  organizationId: tenantOf(tx).organizationId,
  userId,
  clientKind: null,
});

async function targets(tx: Tx, deps: Deps, userId: string, explain = false) {
  const who = { kind: "user" as const, userId };
  const teams: { id: string; name: string }[] = [];
  const rows = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, path: orgUnits.path })
    .from(orgUnits)
    .where(ne(orgUnits.kind, "project"))
    .orderBy(asc(orgUnits.name));
  for (const team of rows) {
    if ((await deps.perms.decide(tx, who, "work_project.create", unitResource(team))).allowed)
      teams.push({ id: team.id, name: team.name });
  }
  const unavailable = explain ? await creationGaps(tx, deps.perms, userId) : [];
  return {
    teams,
    // Agents propose only where a project can be created now (ADR-0106 lists own devices that can't, for people).
    devices: (await creationTargets(tx, deps.perms, userId)).devices.filter((d) => d.ready),
    // OCW-006: why a device the person may use is not a target (never a device they may not use).
    ...(unavailable.length ? { unavailable } : {}),
  };
}
async function prepare(
  tx: Tx,
  deps: Deps,
  userId: string,
  input: Input,
): Promise<ProjectAction | Extract<AgentChannelWorkProjectResponse, { refused: string }>> {
  if ("action" in input) {
    const details = await projectUpdateTarget(tx, deps.core, deps.service, deps.perms, userId, input);
    return details
      ? { kind: "work_project_update", action: input.action, ...details }
      : { refused: "not_allowed" };
  }
  if (
    input.firstPrompt &&
    (isSessionCommand(input.firstPrompt, "claude-code") || detectSensitive(input.firstPrompt).spans.length)
  )
    return { refused: "invalid_prompt" };
  const project = WorkProjectCreationRequest.safeParse({
    name: input.name,
    parentId: input.teamUnitId,
    deviceId: input.deviceId,
    source: input.gitUrl !== undefined ? { kind: "clone", url: input.gitUrl } : { kind: "empty" },
  });
  if (!project.success) return { refused: "clone_url_invalid" };
  const available = await targets(tx, deps, userId);
  const device = available.devices.find((d) => d.deviceId === input.deviceId);
  const team = available.teams.find((t) => t.id === input.teamUnitId);
  const extraTeams = available.teams.filter((t) => input.extraTeamUnitIds?.includes(t.id));
  if (!device || !team || extraTeams.length !== (input.extraTeamUnitIds?.length ?? 0))
    return { refused: "not_allowed" };
  const checked = await checkWorkProject(tx, deps, actor(tx, userId), project.data);
  // An agent never proposes a folder that already exists (ADR-0128), so its code can't come back here.
  if (!checked.ok) return { refused: checked.code === "folder_unsupported" ? "not_allowed" : checked.code };
  return {
    kind: "work_project",
    name: checked.name,
    device,
    team,
    extraTeams,
    gitUrl: input.gitUrl ?? null,
    gitHost: checked.clone?.host ?? null,
    firstPrompt: input.firstPrompt ?? null,
  };
}
async function propose(
  tx: Tx,
  deps: Deps,
  turn: Turn,
  input: Input,
): Promise<AgentChannelWorkProjectResponse> {
  const userId = turn.userId;
  const payload = await prepare(tx, deps, userId, input);
  if ("refused" in payload) return payload;
  const operation = payload.kind === "work_project" ? "create" : "update";
  const kind = "work_project." + operation;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"project-proposal:" + userId},0))`);
  const [existing] = await tx
    .select({ approvalId: workProjectProposals.approvalId })
    .from(workProjectProposals)
    .where(and(eq(workProjectProposals.eventId, turn.eventId), eq(workProjectProposals.payload, payload)));
  if (existing?.approvalId) {
    await deps.approvals.consentPending(tx, existing.approvalId);
    return { approvalId: existing.approvalId, created: false };
  }
  const [today] = await tx
    .select({ n: count() })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, kind),
        eq(approvalRequests.requestedForUserId, userId),
        sql`${approvalRequests.createdAt} >= date_trunc('day',now(),'UTC')`,
      ),
    );
  if ((today?.n ?? 0) >= WORK_PROJECT_DAILY_LIMITS[operation]) return { refused: "daily_limit" };
  const { agentId, eventId, conversationId } = turn;
  const [proposal] = await tx
    .insert(workProjectProposals)
    .values({
      organizationId: tenantOf(tx).organizationId,
      requestedBy: userId,
      agentId,
      eventId,
      conversationId,
      payload,
    })
    .returning();
  if (!proposal) throw new Error("Missing project proposal");
  const [message] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId));
  const { id } = await deps.approvals.request(tx, {
    kind,
    resourceId: proposal.id,
    requestedByAgentId: agentId,
    requestedForUserId: userId,
    eventId,
    card: {
      agentId,
      conversationId,
      inReplyToMessageId: turn.messageId,
      threadRootMessageId: message?.threadId ?? null,
    },
    async linked(current, r) {
      await current
        .update(workProjectProposals)
        .set({ approvalId: r.id, messageId: r.cardMessageId })
        .where(eq(workProjectProposals.id, proposal.id));
    },
  });
  await deps.core.audit.record(tx, {
    action: "work_project.proposed_by_agent",
    resourceType: "work_project_proposal",
    resourceId: proposal.id,
    actorKind: "agent",
    actorId: agentId,
    userId,
    agentId,
    clientKind: "agent",
    metadata: { approvalId: id, eventId, conversationId },
  });
  return { approvalId: id, created: true };
}
async function load(tx: Tx, row: ApprovalRow) {
  const [p] = await tx.select().from(workProjectProposals).where(eq(workProjectProposals.id, row.resourceId));
  if (!p || p.requestedBy !== row.requestedForUserId || p.agentId !== row.requestedByAgentId)
    throw conflict("This proposal is no longer available", "proposal_gone");
  return { p, action: ProjectAction.parse(p.payload) };
}
const givesAccess = (a: ProjectAction) => a.kind === "work_project_update" || a.extraTeams.length > 0;
function projectKind(deps: Deps, kind: "work_project.create" | "work_project.update"): ApprovalKind {
  return {
    kind,
    resourceType: "work_project_proposal",
    mode: "server_apply",
    ttlMs: 24 * 60 * 60 * 1000,
    async sameAction(tx, row) {
      return (await load(tx, row)).action;
    },
    async hashInput(tx, row) {
      const { p, action } = await load(tx, row);
      return [p.requestedBy, p.agentId, p.conversationId, p.eventId, JSON.stringify(action)];
    },
    // ADR-0150: these open a project or a folder to more people, so the person sees which first.
    needsCard: async (tx, row) => givesAccess((await load(tx, row)).action),
    // The card names a repository by its host only, and scrolls a long prompt.
    async answerable(tx, row, { outside }) {
      const { action } = await load(tx, row);
      if (!outside) return true;
      return action.kind === "work_project" && !givesAccess(action) && !action.gitUrl
        ? wholeOnCard(action.firstPrompt ?? "")
        : false;
    },
    async canDecide(tx, userId, row) {
      if (userId !== row.requestedForUserId) return false;
      const [p] = await tx
        .select({ user: workProjectProposals.requestedBy })
        .from(workProjectProposals)
        .where(eq(workProjectProposals.id, row.resourceId));
      return p?.user === userId;
    },
    async isPrivate() {
      return true;
    },
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async view(tx, row) {
      const { title, fields } = composeWorkProjectCard((await load(tx, row)).action);
      return { type: "fields", title, fields };
    },
    async headline(tx, row) {
      const { title } = composeWorkProjectCard((await load(tx, row)).action);
      return { title, context: "Work Zone", requester: "Your agent", tags: [] };
    },
    async card(tx, row) {
      const { action } = await load(tx, row);
      const { title, approve } = composeWorkProjectCard(action);
      return {
        cardKind: action.kind,
        card: {
          kind: "approval",
          title,
          fields: [],
          summary: "A project change needs your approval.",
          status: "pending",
          actions: [{ kind: "open", label: "Review", target: "/approvals/" + row.id }],
        },
        labels: { approve, deny: "Cancel" },
      };
    },
    async link() {
      return { display: "exact", deviceId: null, resultRoute: null, blocked: null };
    },
    async apply(tx, row, ctx) {
      const { p, action } = await load(tx, row);
      const userId = ctx.deciderUserId;
      if (userId !== p.requestedBy) return { ok: false, code: "not_allowed" };
      const [bot] = await tx.select().from(agents).where(eq(agents.id, p.agentId));
      if (!bot || bot.deletedAt || bot.ownerUserId !== userId || bot.scope !== "personal")
        return { ok: false, code: "not_allowed" };
      if (action.kind === "work_project_update") {
        if (kind !== "work_project.update") return { ok: false, code: "not_allowed" };
        const input = {
          projectUnitId: action.project.id,
          ...(action.action === "link_folder"
            ? { action: action.action, folderProjectId: action.target.id }
            : { action: action.action, teamUnitId: action.target.id }),
        };
        const applied = await projectUpdateTarget(tx, deps.core, deps.service, deps.perms, userId, input, {
          kind: "update",
          projectName: action.project.name,
          targetName: action.target.name,
        });
        if (!applied) return { ok: false, code: "not_allowed" };
        return { ok: true };
      }
      if (kind !== "work_project.create") return { ok: false, code: "not_allowed" };
      // The hash protects the stored review. A rename in a source table must also invalidate
      // that review, even though the underlying identifiers have not changed.
      const named = [action.team, ...action.extraTeams];
      const current = await tx
        .select({ id: orgUnits.id, name: orgUnits.name })
        .from(orgUnits)
        .where(
          inArray(
            orgUnits.id,
            named.map((t) => t.id),
          ),
        )
        .orderBy(asc(orgUnits.id))
        .for("share");
      if (!named.every((t) => current.some((u) => u.id === t.id && u.name === t.name)))
        return { ok: false, code: "not_allowed" };
      const [host] = await tx
        .select({ name: devices.name, kind: devices.hostKind })
        .from(devices)
        .where(eq(devices.id, action.device.deviceId))
        .for("share");
      if (!host || host.name !== action.device.name || host.kind !== action.device.hostKind)
        return { ok: false, code: "not_allowed" };
      const result = await createWorkProject(tx, deps, actor(tx, userId), {
        name: action.name,
        parentId: action.team.id,
        deviceId: action.device.deviceId,
        source: action.gitUrl ? { kind: "clone", url: action.gitUrl } : { kind: "empty" },
      });
      if (!result.ok) return { ok: false, code: result.code };
      await tx
        .update(workProjectCreations)
        .set({
          approvalId: row.id,
          cardMessageId: p.messageId,
          firstPrompt: action.firstPrompt,
          extraTeamUnitIds: action.extraTeams.map((t) => t.id),
        })
        .where(eq(workProjectCreations.id, result.creation.id));
      await tx
        .update(workProjectProposals)
        .set({ creationId: result.creation.id })
        .where(eq(workProjectProposals.id, p.id));
      return { ok: true };
    },
  };
}

export function registerWorkProjectKinds(deps: Deps): ProjectToolService {
  for (const kind of ["work_project.create", "work_project.update"] as const)
    deps.approvals.register(projectKind(deps, kind));
  for (const kind of ["work_project", "work_project_update"] as const)
    deps.core.chatAgent.registerCardView(kind, { viewsOf: projectCardViews });
  return {
    async targets(tx, userId) {
      if (
        !(await deps.perms.decide(tx, { kind: "user", userId }, "work_session.create", orgResource())).allowed
      )
        return { refused: "not_allowed" };
      return targets(tx, deps, userId, true);
    },
    propose: (tx, turn, input) => propose(tx, deps, turn, input),
  };
}

/** Only the device's success creates a unit. Each optional follow-up has its own savepoint, so a
 * newly-revoked right or an unavailable runtime leaves the project and the other granted teams intact.
 * Why the first session did not start stays on the creation, so its card can say it. */
export async function finishProjectProposal(
  tx: Tx,
  deps: Pick<Deps, "core" | "perms" | "service">,
  start: WorkSessionStartFn,
  creation: typeof workProjectCreations.$inferSelect,
  unitId: string,
  folderId: string,
) {
  if (!creation.approvalId) return;
  const [proposal] = await tx
    .select()
    .from(workProjectProposals)
    .where(eq(workProjectProposals.approvalId, creation.approvalId));
  if (!proposal) return;
  const action = ProjectAction.parse(proposal.payload);
  if (action.kind !== "work_project") throw new Error("Expected a project creation proposal");
  const granted: string[] = [];
  for (const teamUnitId of creation.extraTeamUnitIds) {
    const reviewed = action.extraTeams.find((team) => team.id === teamUnitId);
    if (!reviewed) continue;
    const result = await withSavepoint(
      tx,
      (sp) =>
        projectUpdateTarget(
          sp,
          deps.core,
          deps.service,
          deps.perms,
          creation.requestedBy,
          { action: "assign_team", projectUnitId: unitId, teamUnitId },
          { kind: "creation", projectName: action.name, targetName: reviewed.name },
        ),
      Boolean,
    ).catch(() => null);
    if (result) granted.push(teamUnitId);
  }
  let firstSessionId: string | null = null;
  let errorCode: string | null = null;
  if (creation.firstPrompt) {
    const prompt = creation.firstPrompt,
      approvalId = creation.approvalId;
    const result = await withSavepoint(
      tx,
      (sp) =>
        start(
          sp,
          actor(sp, creation.requestedBy),
          { projectId: folderId, deviceId: creation.deviceId, prompt },
          { approvalId, proposedByAgentId: proposal.agentId },
        ),
      (r) => r.ok,
    ).catch((err: unknown) => {
      if (err instanceof HttpError && err.statusCode < 500) return { ok: false as const, code: err.code };
      deps.core.log.warn(
        { creationId: creation.id, error: err instanceof Error ? err.name : "unknown" },
        "The first session of a new project did not start",
      );
      return { ok: false as const, code: "internal_error" };
    });
    if (result.ok) firstSessionId = result.session.id;
    else errorCode = result.code;
  }
  await tx
    .update(workProjectCreations)
    .set({ firstSessionId, errorCode, extraTeamUnitIds: granted })
    .where(eq(workProjectCreations.id, creation.id));
  await updateWorkProjectCard(tx, deps.core, creation.cardMessageId);
}
