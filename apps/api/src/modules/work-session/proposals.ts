import {
  type AgentCardField,
  type AgentChannelWorkZoneProjectsResponse,
  type AgentChannelWorkZonePropose,
  type AgentChannelWorkZoneProposeResponse,
  APP_REVIEW_LIMITS,
  type ApprovalHeadline,
  ApprovalOrigin,
  type ApprovalView,
  isPrivateBotChat,
  PERMISSION_MODE_LABELS,
  type RuntimeId,
  RuntimeInfo,
  StartCheckReason,
  startCheckNotice,
  WORK_ZONE_PROPOSAL_LIMITS,
  WORK_ZONE_START_KIND,
  WORK_ZONE_WAITING_CODE,
  type WorkFinding,
  type WorkZoneProposalRefusal,
  type WorkZoneProposalState,
  type WorkZoneProposalView,
  type WorkZoneStartBlock,
} from "@ocw/contracts";
import {
  agents,
  type agentTurns,
  approvalRequests,
  conversations,
  devices,
  messages,
  orgMembers,
  orgUnits,
  projects,
  type Tx,
  tenantOf,
  workProjectRepos,
  workZoneProposals,
} from "@ocw/db";
import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { previewAccountSources } from "../account-pool";
import {
  type ApplyResult,
  type ApprovalCardContent,
  type ApprovalKind,
  type ApprovalRow,
  type ApprovalService,
  consentScope,
  type HashAtom,
  type JudgedAction,
  orderIsTheirs,
  outsideOf,
  type PreparedStartCheck,
  reportConsent,
  writtenBefore,
} from "../approval";
import { deviceFacts, loadDeviceAccess } from "../device";
import { orgResource, type PermissionService } from "../organization";
import { followWorkSession } from "./chat-follow";
import { isProjectArchived, projectFacts } from "./projects";
import {
  type HttpStartResult,
  isSessionCommand,
  type WorkSessionActor,
  type WorkSessionStartInput,
  type WorkSessionStartOptions,
  type WorkSessionStartResult,
} from "./start";
import { audienceTarget, projectAccessDenial } from "./visibility";

/**
 * Phase 07.5-08 (D-03, D-04, P-08, APPROVE-03, APPROVE-04): Work Zone proposals. A bot proposes a session (project,
 * device, prompt, runtime; never a mode, model or setting) for the human of its turn; the proposal is stored, mirrored
 * as a platform-owned `work_zone` card in the turn's conversation, and only that human may start it. Start runs
 * `createWorkSession` as them, in their own decision transaction, so it passes exactly the checks a person's click
 * does and never starts above `default`. Every id is resolved inside the caller's tenant transaction (RLS): several
 * proposal columns (conversation, event, requester) have no foreign key. Audit rows carry ids and the prompt's length,
 * never the prompt.
 */

type AgentTurnRow = typeof agentTurns.$inferSelect;
type ProposalRow = typeof workZoneProposals.$inferSelect;
type DeviceRow = typeof devices.$inferSelect;

export const WORK_ZONE_PROPOSAL_RESOURCE = "work_zone_proposal";

/** `createWorkSession` with its dependencies bound (the work-session module's `start`). */
export type WorkSessionStartFn = (
  tx: Tx,
  actor: WorkSessionActor,
  input: WorkSessionStartInput,
  opts?: WorkSessionStartOptions,
) => Promise<WorkSessionStartResult>;

/** The same for a person's Start on a proposal: on someone else's device it may answer with a private request to its owner. */
export type ProposalStartFn = (...args: Parameters<WorkSessionStartFn>) => Promise<HttpStartResult>;

export interface WorkZoneProposalDeps {
  core: Pick<Core, "audit">;
  perms: PermissionService;
  approvals: Pick<ApprovalService, "request" | "consentPending" | "prepareStart">;
}

/** Where a person's Start left the proposal (ADR-0154). */
export type ProposalStartOutcome =
  | { state: "started"; workSessionId: string }
  /** The session starts by itself once the owner of the device allows it. */
  | { state: "waiting_for_owner"; ownerName: string; until: string }
  | { state: "failed"; code: string };

/** ADR-0173: what the night review of a mini app leaves for the morning. `itemId` is stored as the proposal's event. */
export interface FindingProposal {
  itemId: string;
  agentId: string;
  conversationId: string;
  projectId: string;
  runtime: RuntimeId;
  title: string;
  prompt: string;
  finding: WorkFinding;
}

/** What the Agent Channel routes call (the work-session module's `proposals`). */
export interface WorkZoneProposalService {
  /**
   * `tainted` (07.16 D-18): the caller already knows the order comes after outside content. Otherwise the turn's marks and
   * its chat say it, unless the person typed the whole order (ADR-0181). The card then says so, and so does the session.
   */
  propose(
    tx: Tx,
    p: { turn: AgentTurnRow; input: AgentChannelWorkZonePropose; tainted?: boolean },
  ): Promise<AgentChannelWorkZoneProposeResponse>;
  /** ADR-0181: what a separate model must read before `propose` runs under the same claim; null = nothing. */
  prepare(
    tx: Tx,
    p: { turn: AgentTurnRow; input: AgentChannelWorkZonePropose },
  ): Promise<PreparedStartCheck | null>;
  listProjects(
    tx: Tx,
    p: { turn: Pick<AgentTurnRow, "userId"> },
  ): Promise<AgentChannelWorkZoneProjectsResponse>;
  /**
   * ADR-0173: the same proposal without an agent's turn, for the person whose tenant transaction this is. The computer
   * may be off: it waits for days, and Start checks everything again. The caller tells the person.
   */
  proposeFinding(tx: Tx, p: FindingProposal): Promise<{ approvalId: string }>;
  /**
   * The one way to start a proposal without its card (ADR-0154): `userId` pressed Start, or said so in words the caller
   * already accepted as their consent. Runs in that person's tenant transaction and goes through the approval decision,
   * so the hash, the audit, the card and the agent's turn are those of a click. 404 for anyone the proposal is not for;
   * 409 `approval_already_decided` / `approval_expired` when it is not live any more.
   */
  start(tx: Tx, p: { approvalId: string; userId: string }): Promise<ProposalStartOutcome>;
}

const RUNTIME_LABEL: Record<RuntimeId, string> = { "claude-code": "Claude Code", codex: "Codex" };
/** The proposal input has no runtime: the default runtime of a session start (`createWorkSession`). */
const DEFAULT_RUNTIME: RuntimeId = "claude-code";
const GONE_TITLE = "This proposal no longer exists.";
/** How long the owner of a device has to answer a request (`work_session_admissions.expires_at`). */
const OWNER_ANSWER_MS = 24 * 60 * 60 * 1000;
/** 07.16 D-18 (PD-15): the notice of a proposal made after the bot read outside content. */
export const TAINTED_PROPOSAL_NOTICE =
  "Proposed after reading outside content. Read the prompt before you start it.";
/** ADR-0173: every finding was written from entries of an app, whoever wrote them. */
const FINDING_NOTICE = "It was written from what people put in the app. Read the prompt before you start it.";
const MAX_PROJECTS = 50;

const runtimesOf = (d: DeviceRow): RuntimeInfo[] => z.array(RuntimeInfo).catch([]).parse(d.runtimeInfo);

/**
 * Which installed runtimes of the device can run a session now (07.18, D-15, PD-16, PD-17): the rule
 * `createWorkSession` decides with, read only (no rotation moved). A ready pool account serves a runtime that is not
 * signed in on a pool-capable device; otherwise its own login must be signed in and the policy must allow it (a pool
 * with no ready account and fallback off serves nothing). A device without pool support: its own login, as before.
 * 07.18.1 (D-13): `update_needed` (only an app update would let the pool serve) and `none` are unavailable; only
 * `pool`, or `device_login` with the runtime signed in, are.
 */
async function availableRuntimes(tx: Tx, d: DeviceRow): Promise<Map<RuntimeId, boolean>> {
  const preview = await previewAccountSources(tx, { deviceId: d.id, now: new Date() });
  const out = new Map<RuntimeId, boolean>();
  for (const r of runtimesOf(d)) {
    const source = preview?.[r.id].source;
    const usable = r.installed && !r.unavailable && r.capabilities?.supportsPermissionModes.length !== 0;
    out.set(
      r.id,
      !out.has(r.id) && usable && (source === "pool" || (source === "device_login" && r.loggedIn)),
    );
  }
  return out;
}

/** The card's prompt excerpt: at most 500 UTF-16 units, never a split surrogate pair. */
function excerpt(prompt: string): string {
  const max = WORK_ZONE_PROPOSAL_LIMITS.excerptChars;
  if (prompt.length <= max) return prompt;
  let cut = prompt.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

const titleOf = (projectName: string, p?: Pick<ProposalRow, "title">) =>
  p?.title ?? `Start a session in ${projectName}`.slice(0, 200);

/** Why the person should read it with care (ADR-0181). */
const noticesOf = (p: ProposalRow): string[] =>
  [
    p.finding ? FINDING_NOTICE : p.tainted ? TAINTED_PROPOSAL_NOTICE : null,
    startCheckNotice(z.array(StartCheckReason).catch(["unchecked"]).parse(p.startReview)),
  ].filter((text) => text !== null);

async function loadProposal(tx: Tx, id: string): Promise<ProposalRow | null> {
  const [p] = await tx.select().from(workZoneProposals).where(eq(workZoneProposals.id, id)).limit(1);
  return p ?? null;
}

/**
 * `work_session.create` for a member, decided by the resolver (07.3's Work Zone module deny included). Exported for the
 * bot profile's sponsor checks (07.16, PD-04, PD-05): one copy of each sponsor rule.
 */
export async function mayCreate(tx: Tx, perms: PermissionService, userId: string): Promise<boolean> {
  return (await perms.decide(tx, { kind: "user", userId }, "work_session.create", orgResource())).allowed;
}

/** `device.use` for a member on a device (own, shared or granted; never revoked), as a human start decides it. */
export async function mayUse(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  d: DeviceRow,
  /** The folder it is for: a grant on it counts too (ADR-0127). Absent = the device as a whole. */
  projectId?: string,
): Promise<boolean> {
  const onDevice = await loadDeviceAccess(tx, userId);
  const access = projectId ? onDevice.onProject(projectId) : onDevice;
  return (await perms.decide(tx, { kind: "user", userId }, "device.use", deviceFacts(d, userId, access)))
    .allowed;
}

/** Project access for a repository linked to a team project (D-13), as `createWorkSession` decides it; true for others. */
export async function mayStartIn(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const target = await audienceTarget(tx, projectId);
  if (!target?.unit) return true;
  return (await projectAccessDenial(tx, perms, userId, target.unit)) === null;
}

async function namesOf(tx: Tx, p: Pick<ProposalRow, "agentId" | "requestedForUserId">) {
  const [bot] = await tx
    .select({ name: agents.name, deletedAt: agents.deletedAt })
    .from(agents)
    .where(eq(agents.id, p.agentId))
    .limit(1);
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, p.requestedForUserId))
    .limit(1);
  return {
    bot: bot && bot.deletedAt === null ? bot.name : "Deleted bot",
    person: person?.name ?? "Former member",
  };
}

async function originOf(tx: Tx, conversationId: string): Promise<ApprovalOrigin | null> {
  const [conv] = await tx
    .select({ kind: conversations.kind, name: conversations.name })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv) return null;
  // A person's private chat with their bot (`isPrivateBotChat`: the DM and, 07.23 D-02, an agent chat) reads as the DM:
  // unnamed, since its only reader is the person the proposal is for.
  const privateChat = isPrivateBotChat(conv.kind);
  const parsed = ApprovalOrigin.safeParse({
    kind: privateChat ? "dm" : conv.kind,
    name: privateChat ? null : (conv.name?.slice(0, 200) ?? null),
  });
  return parsed.success ? parsed.data : null;
}

interface LiveState {
  project: { id: string; name: string; removed: boolean };
  device: { id: string; name: string; online: boolean; usable: boolean };
  runtime: { id: RuntimeId; label: string; available: boolean };
  /** Why the requester cannot start it right now (null: they can). */
  blocked: WorkZoneStartBlock | null;
}

/**
 * The proposal's project, device and runtime as they are NOW, for its requester (the only decider): the card's
 * device state, the review's facts and `startBlocked` (UI-SPEC R9). Start re-checks all of it in `createWorkSession`.
 */
async function liveState(tx: Tx, perms: PermissionService, p: ProposalRow): Promise<LiveState> {
  const [proj] = await tx
    .select()
    .from(projects)
    .where(
      and(eq(projects.kind, "folder"), isNull(projects.folderPreparationId), eq(projects.id, p.projectId)),
    )
    .limit(1);
  const [dev] = await tx.select().from(devices).where(eq(devices.id, p.deviceId)).limit(1);
  const allowed = await mayCreate(tx, perms, p.requestedForUserId);
  const usable = dev ? await mayUse(tx, perms, p.requestedForUserId, dev, p.projectId) : false;
  const available = dev ? (await availableRuntimes(tx, dev)).get(p.runtime) === true : false;
  const removed = !proj || proj.removedAt !== null || proj.deviceId !== p.deviceId;
  const online = dev?.status === "online";
  // D-13 (P-12), in `createWorkSession`'s order: a repository of a team project also needs project access.
  const unit = removed ? null : ((await audienceTarget(tx, p.projectId))?.unit ?? null);
  const inProject = !unit || (await projectAccessDenial(tx, perms, p.requestedForUserId, unit)) === null;
  const blocked: WorkZoneStartBlock | null = !allowed
    ? "not_allowed"
    : removed
      ? "project_not_found"
      : !usable
        ? "device_not_shared"
        : !inProject
          ? "not_in_project"
          : unit && (await isProjectArchived(tx, unit.id))
            ? "project_archived"
            : !online
              ? "device_offline"
              : !available
                ? "runtime_unavailable"
                : // ADR-0104: nobody else's device takes a new session without a current signed identity.
                  dev && dev.ownerUserId !== p.requestedForUserId && dev.identityState !== "bound"
                  ? "host_unavailable"
                  : null;
  return {
    project: { id: p.projectId, name: (proj?.name ?? "Removed project").slice(0, 200), removed },
    device: { id: p.deviceId, name: (dev?.name ?? "Removed device").slice(0, 120), online, usable },
    runtime: { id: p.runtime, label: RUNTIME_LABEL[p.runtime], available },
    blocked,
  };
}

/** ADR-0154: who has to allow a start that was pressed, until when; null when it does not wait. */
async function ownerWait(
  tx: Tx,
  row: Pick<ApprovalRow, "status" | "decidedAt">,
  p: ProposalRow,
): Promise<{ ownerName: string; until: string } | null> {
  if (row.status !== "approved" || !p.admissionId || !row.decidedAt) return null;
  const [owner] = await tx
    .select({ name: orgMembers.displayName })
    .from(devices)
    .innerJoin(orgMembers, eq(orgMembers.userId, devices.ownerUserId))
    .where(eq(devices.id, p.deviceId))
    .limit(1);
  return {
    ownerName: (owner?.name ?? "the device's owner").slice(0, 200),
    until: new Date(Date.parse(row.decidedAt) + OWNER_ANSWER_MS).toISOString(),
  };
}

interface StartOf {
  agentId: string;
  userId: string;
  projectId: string;
  deviceId: string;
  runtime: RuntimeId;
  prompt: string;
}

/** What a start's hash covers: the same before the proposal is stored as after it. */
const startAtoms = (p: StartOf): HashAtom[] => [
  p.agentId,
  p.userId,
  p.projectId,
  p.deviceId,
  p.runtime,
  sha256Hex(p.prompt),
];

/** The start as people read it, with the other places they could have meant (ADR-0181); null when it is gone. */
async function startAction(tx: Tx, perms: PermissionService, p: StartOf): Promise<JudgedAction | null> {
  const { projects: all } = await listProposableProjects(tx, { perms }, { turn: { userId: p.userId } });
  const isIt = (x: (typeof all)[number]) => x.projectId === p.projectId && x.device.id === p.deviceId;
  const it = all.find(isIt);
  if (!it) return null;
  const others = all.filter((x) => !isIt(x));
  return {
    project: it.name,
    device: it.device.name,
    runtime: RUNTIME_LABEL[p.runtime],
    order: p.prompt,
    shownWhole: p.prompt.length <= WORK_ZONE_PROPOSAL_LIMITS.excerptChars,
    // The list is cut, so the ones easiest to mistake for it come first.
    others: [...others.filter((x) => x.name === it.name), ...others.filter((x) => x.name !== it.name)].map(
      (x) => ({ project: x.name, device: x.device.name }),
    ),
  };
}

// ---------------------------------------------------------------- the approval kind

/**
 * `work_zone.start` (`server_apply`, 24 h): Start creates the session as the person who pressed it, who must be the
 * human the bot proposed it for and still hold `work_session.create`. `device.use`, the device's state and the runtime
 * are checked by `createWorkSession` inside `apply`, so a share revoked or a device gone offline since the proposal is
 * a failed request with that code (the card says why), never a session. On someone else's device without their standing
 * permission (ADR-0085), Start asks them and the request waits for the answer (ADR-0154).
 */
export function workZoneStartKind(deps: {
  core: Core;
  perms: PermissionService;
  start: ProposalStartFn;
}): ApprovalKind {
  const { perms } = deps;
  return {
    kind: WORK_ZONE_START_KIND,
    mode: "server_apply",
    resourceType: WORK_ZONE_PROPOSAL_RESOURCE,
    ttlMs: WORK_ZONE_PROPOSAL_LIMITS.pendingTtlMs,
    maxTtlMs: FINDING_TTL_MS,

    // ADR-0173: the review tells about all of a night's proposals at once, and hears each answer itself.
    async quiet(tx, row) {
      return !!(await loadProposal(tx, row.resourceId))?.finding;
    },
    async settled(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (p?.finding) await reviewDecided(tx, deps.core, p, p.finding);
    },

    async sameAction(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      return p ? [p.projectId, p.deviceId, p.runtime, p.prompt] : [row.id];
    },
    async hashInput(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) throw conflict(GONE_TITLE, "proposal_gone");
      return [
        ...startAtoms({ ...p, userId: p.requestedForUserId }),
        ...(p.finding ? [p.title, sha256Hex(JSON.stringify(p.finding))] : []),
      ];
    },

    async canDecide(tx, deciderUserId, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (!p || deciderUserId !== p.requestedForUserId || deciderUserId !== row.requestedForUserId)
        return false;
      return mayCreate(tx, perms, deciderUserId);
    },

    async audience(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      return p ? [p.requestedForUserId] : [];
    },

    async gone(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return "proposal_gone";
      const [bot] = await tx
        .select({ deletedAt: agents.deletedAt })
        .from(agents)
        .where(eq(agents.id, p.agentId))
        .limit(1);
      return !bot || bot.deletedAt !== null ? "bot_deleted" : null;
    },

    async view(tx, row): Promise<ApprovalView> {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return { type: "fields", title: GONE_TITLE, fields: [] };
      const live = await liveState(tx, perms, p);
      const who = await namesOf(tx, p);
      const view: WorkZoneProposalView = {
        type: "work_zone_proposal",
        title: titleOf(live.project.name, p),
        project: live.project,
        device: live.device,
        runtime: live.runtime,
        mode: "default",
        prompt: p.prompt,
        written: await writtenBefore(tx, p.id),
        notices: noticesOf(p),
        agent: { id: p.agentId, displayName: who.bot.slice(0, 200) },
        requestedFor: { id: p.requestedForUserId, displayName: who.person.slice(0, 200) },
        origin: await originOf(tx, p.conversationId),
        workSessionId: p.workSessionId,
        startBlocked: row.status === "pending" ? live.blocked : null,
        waiting: await ownerWait(tx, row, p),
        ...(p.finding ? { finding: p.finding } : {}),
      };
      return view;
    },

    async headline(tx, row): Promise<ApprovalHeadline> {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return { title: GONE_TITLE, context: null, requester: "", tags: [] };
      const live = await liveState(tx, perms, p);
      const who = await namesOf(tx, p);
      return {
        title: titleOf(live.project.name, p),
        context: `${live.device.name} · ${live.runtime.label}`.slice(0, 120),
        requester: `${who.bot} for ${who.person}`.slice(0, 200),
        tags: [],
        agent: { id: p.agentId, displayName: who.bot.slice(0, 200) },
        origin: await originOf(tx, p.conversationId),
        chips: [
          {
            kind: "device",
            label: live.device.name.slice(0, 80),
            state: live.device.online ? "online" : "offline",
          },
        ],
      };
    },

    async link(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return { display: "exact", deviceId: null, resultRoute: null, blocked: null };
      const pending = row.status === "pending";
      const wait = await ownerWait(tx, row, p);
      return {
        // ADR-0181: a long order is an excerpt on the card, and one that needs a careful look is started only where all
        // of it was read: the review, or the card once it loaded the review.
        display:
          !p.tainted && p.prompt.length <= WORK_ZONE_PROPOSAL_LIMITS.excerptChars ? "exact" : "summary",
        deviceId: p.deviceId,
        resultRoute: row.status === "applied" && p.workSessionId ? `/work-zone/${p.workSessionId}` : null,
        blocked: pending ? (await liveState(tx, perms, p)).blocked : null,
        waitingFor: wait?.ownerName ?? null,
        ...(wait ? { useBy: wait.until } : {}),
      };
    },

    // ADR-0150: before any outside content reached the chat, a yes to its card is enough. A finding of the night only
    // starts on Tandem's own screen (ADR-0173): nobody asked for it, and strangers' words are in it.
    async answerable(tx, row, { outside }) {
      return !outside && !(await loadProposal(tx, row.resourceId))?.finding;
    },
    // ADR-0181: after it, a separate model reads whether their words ask for exactly this. It is never asked about a
    // finding, and without its answer nothing starts.
    async judged(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      return p && !p.finding ? startAction(tx, perms, { ...p, userId: p.requestedForUserId }) : null;
    },

    async card(tx, row) {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) throw conflict(GONE_TITLE, "proposal_gone");
      const live = await liveState(tx, perms, p);
      const who = await namesOf(tx, p);
      const title = titleOf(live.project.name, p);
      if (p.finding) return findingCard(row, title, live, p.finding);
      const shown = excerpt(p.prompt);
      const fields: AgentCardField[] = [
        { label: "Project", value: live.project.name },
        { label: "Device", value: deviceText(live) },
        { label: "Runtime", value: live.runtime.label },
        // UI-SPEC R8: a proposal only ever starts in `default`, named with the web's plain word (07.22 D-11).
        { label: "Mode", value: PERMISSION_MODE_LABELS.default },
        { label: "For", value: `${who.person} · proposed by ${who.bot}`.slice(0, 500) },
        { label: "Prompt", value: shown },
      ];
      const notices = noticesOf(p);
      return {
        cardKind: "work_zone",
        card: {
          kind: "work_zone",
          title,
          fields,
          status: "pending",
          actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
          summary: shown,
          // D-18: the person reviews the exact prompt knowing the bot read outside content first.
          ...(notices.length ? { notices: notices.map((text) => ({ tone: "warning" as const, text })) } : {}),
        },
        labels: { approve: "Start session", deny: "Dismiss", open: "Review" },
      };
    },

    async apply(tx, row, ctx): Promise<ApplyResult> {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return { ok: false, code: "proposal_gone" };
      // Defence in depth: `canDecide` already required the requester; the session is theirs or nobody's.
      if (ctx.deciderUserId !== p.requestedForUserId) return { ok: false, code: "not_allowed" };
      const { organizationId } = tenantOf(tx);
      // Only these four fields: no mode, model or setting, so the session starts at `default` (or lower). A proposal
      // made after outside content marks the first prompt tainted (D-18); the session is the person's, never tainted.
      let res: HttpStartResult;
      try {
        res = await deps.start(
          tx,
          { userId: ctx.deciderUserId, organizationId, clientKind: null },
          {
            projectId: p.projectId,
            deviceId: p.deviceId,
            runtime: p.runtime,
            prompt: p.prompt,
            ...(p.title ? { title: p.title } : {}),
          },
          {
            proposedByAgentId: p.agentId,
            approvalId: row.id,
            ...(p.tainted ? { firstPromptTainted: true } : {}),
          },
        );
      } catch (err) {
        // A refusal is an answer the card can show. Thrown further it would undo the click and say nothing.
        if (err instanceof HttpError && err.statusCode < 500) return { ok: false, code: err.code };
        throw err;
      }
      if (!res.ok) return { ok: false, code: res.code };
      if ("draft" in res) {
        await tx
          .update(workZoneProposals)
          .set({ admissionId: res.draft.requestId })
          .where(eq(workZoneProposals.id, p.id));
        return { ok: true, waiting: WORK_ZONE_WAITING_CODE };
      }
      await tx
        .update(workZoneProposals)
        .set({ workSessionId: res.session.id })
        .where(eq(workZoneProposals.id, p.id));
      if (p.finding) await reviewDecided(tx, deps.core, p, p.finding);
      else await followWorkSession(tx, deps.core, { ...p, sessionId: res.session.id });
      return { ok: true };
    },
  };
}

const FINDING_TTL_MS = APP_REVIEW_LIMITS.proposalDays * 24 * 60 * 60 * 1000;

/** The review moves on at once; its minute tick would do the same. */
const reviewDecided = (tx: Tx, core: Pick<Core, "jobs">, p: ProposalRow, finding: WorkFinding) =>
  core.jobs.sendInTx(tx, "app_review.advance", {
    organizationId: p.organizationId,
    userId: p.requestedForUserId,
    appId: finding.app.id,
  });

const deviceText = (live: LiveState) => `${live.device.name} · ${live.device.online ? "Online" : "Offline"}`;

function findingCard(row: ApprovalRow, title: string, live: LiveState, f: WorkFinding): ApprovalCardContent {
  const files = f.files.length ? f.files.join("\n") : "";
  return {
    cardKind: "work_zone",
    card: {
      kind: "work_zone",
      title,
      fields: [
        { label: "Cause", value: excerpt(f.cause) },
        { label: "Plan", value: excerpt(f.plan) },
        ...(files ? [{ label: "Files", value: excerpt(files) }] : []),
        { label: "Risk", value: excerpt(f.risk) },
        { label: "Asked in", value: `${f.app.name} · ${f.rows} ${f.rows === 1 ? "entry" : "entries"}` },
        { label: "Project", value: live.project.name },
        { label: "Device", value: deviceText(live) },
        { label: "Runtime", value: live.runtime.label },
      ],
      status: "pending",
      actions: [{ kind: "open", label: "See prompt", target: `/approvals/${row.id}` }],
      notices: [{ tone: "warning", text: FINDING_NOTICE }],
      summary: excerpt(f.cause),
    },
    labels: { approve: "Start", deny: "Discard", open: "See prompt" },
  };
}

/** `WorkZoneProposalService.proposeFinding`. */
export async function proposeFinding(
  tx: Tx,
  { core, approvals }: WorkZoneProposalDeps,
  p: FindingProposal,
): Promise<{ approvalId: string }> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("a proposal is for a person");
  const [project] = await tx
    .select({ deviceId: projects.deviceId })
    .from(projects)
    .where(eq(projects.id, p.projectId));
  if (!project) throw new Error("the review checks its project first");
  const prompt = p.prompt.trim();
  const [proposal] = await tx
    .insert(workZoneProposals)
    .values({
      organizationId,
      agentId: p.agentId,
      requestedForUserId: userId,
      conversationId: p.conversationId,
      threadRootMessageId: null,
      eventId: p.itemId,
      projectId: p.projectId,
      deviceId: project.deviceId,
      runtime: p.runtime,
      prompt,
      promptSha256: sha256Hex(prompt),
      tainted: true,
      title: p.title,
      finding: p.finding,
    })
    .returning({ id: workZoneProposals.id });
  if (!proposal) throw new Error("work zone proposal insert returned no row");
  const { id: approvalId } = await approvals.request(tx, {
    kind: WORK_ZONE_START_KIND,
    resourceId: proposal.id,
    requestedByAgentId: p.agentId,
    requestedForUserId: userId,
    eventId: null,
    ttlMs: FINDING_TTL_MS,
    card: { agentId: p.agentId, conversationId: p.conversationId, threadRootMessageId: null },
  });
  await core.audit.record(tx, {
    action: "work_zone.proposed",
    resourceType: WORK_ZONE_PROPOSAL_RESOURCE,
    resourceId: proposal.id,
    actorKind: "agent",
    actorId: p.agentId,
    agentId: p.agentId,
    userId,
    deviceId: project.deviceId,
    metadata: {
      proposalId: proposal.id,
      approvalId,
      projectId: p.projectId,
      deviceId: project.deviceId,
      runtime: p.runtime,
      tainted: true,
      appId: p.finding.app.id,
      promptChars: prompt.length,
    },
  });
  return { approvalId };
}

/** `WorkZoneProposalService.start`. */
export async function startProposal(
  tx: Tx,
  approvals: Pick<ApprovalService, "get" | "decide">,
  { approvalId, userId }: { approvalId: string; userId: string },
): Promise<ProposalStartOutcome> {
  const shown = await approvals.get(tx, approvalId, userId);
  if (shown.kind !== WORK_ZONE_START_KIND) throw notFound("Approval not found", "approval_not_found");
  const done = await approvals.decide(tx, {
    id: approvalId,
    deciderUserId: userId,
    outcome: "approved",
    actionHash: shown.actionHash,
  });
  if (done.status === "failed") return { state: "failed", code: done.resultCode ?? "start_failed" };
  const { view } = await approvals.get(tx, approvalId, userId);
  if (view.type === "work_zone_proposal") {
    if (view.workSessionId) return { state: "started", workSessionId: view.workSessionId };
    if (view.waiting) return { state: "waiting_for_owner", ...view.waiting };
  }
  throw new Error("a started proposal has neither a session nor a wait");
}

// ---------------------------------------------------------------- proposing

/** Where a proposal is, for the agent that made it. */
function stateOf(row: Pick<ApprovalRow, "status"> & { expired: boolean }): WorkZoneProposalState {
  switch (row.status) {
    case "pending":
      return row.expired ? "expired" : "pending";
    case "approved":
      return "waiting_for_owner";
    case "applied":
      return "started";
    case "denied":
      return "dismissed";
    case "expired":
      return "expired";
    default:
      return "failed";
  }
}

/** Outside content reached this private chat before, although this turn carries no mark. */
async function afterOutside(tx: Tx, turn: AgentTurnRow): Promise<boolean> {
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId))
    .limit(1);
  return !!conv && isPrivateBotChat(conv.kind) && (await outsideOf(tx, turn)) !== "never";
}

/** ADR-0181: a turn that read nothing from outside itself, with an order the person typed whole: the text is theirs. */
const isTheirs = async (tx: Tx, turn: AgentTurnRow, prompt: string): Promise<boolean> =>
  ((!turn.tainted && !turn.sessionOutputRead && !turn.memberData) || turn.taintInherited) &&
  (await orderIsTheirs(tx, turn, prompt));

/** `WorkZoneProposalService.prepare`: the same action `propose` will store, read before it. */
export async function prepareProposal(
  tx: Tx,
  { perms, approvals }: Pick<WorkZoneProposalDeps, "perms" | "approvals">,
  { turn, input }: { turn: AgentTurnRow; input: AgentChannelWorkZonePropose },
): Promise<PreparedStartCheck | null> {
  const start: StartOf = {
    agentId: turn.agentId,
    userId: turn.userId,
    projectId: input.projectId,
    deviceId: input.deviceId,
    runtime: input.runtime ?? DEFAULT_RUNTIME,
    prompt: input.prompt.trim(),
  };
  const action = await startAction(tx, perms, start);
  return (
    action &&
    approvals.prepareStart(tx, {
      agentId: turn.agentId,
      kind: WORK_ZONE_START_KIND,
      atoms: startAtoms(start),
      action,
    })
  );
}

/**
 * Proposes a session for the turn's human. The route has already found the live turn, required the tool in it and
 * claimed the call as side-effecting. Checks, in order, in this one transaction:
 * `work_session.create` → slash-command prompt → project on `deviceId` → `device.use` → online → runtime installed and
 * signed in → an identical proposal (same approval back) → at most 3 pending per (bot, human) → store, request, card.
 * A refusal stores and posts nothing and is audited with its code.
 *
 * A proposal after outside content (07.16 D-18, ADR-0181) passes the same checks for the same human; the row is stored
 * `tainted = true`, its card carries the warning notice and its audits say `tainted: true`.
 */
export async function proposeWorkZone(
  tx: Tx,
  deps: WorkZoneProposalDeps,
  p: { turn: AgentTurnRow; input: AgentChannelWorkZonePropose; tainted?: boolean },
): Promise<AgentChannelWorkZoneProposeResponse> {
  const { core, perms } = deps;
  const { turn, input } = p;
  const human = turn.userId;
  const runtime = input.runtime ?? DEFAULT_RUNTIME;
  const prompt = input.prompt.trim();
  const tainted =
    p.tainted === true ||
    ((turn.tainted || turn.sessionOutputRead || (await afterOutside(tx, turn))) &&
      !(await isTheirs(tx, turn, prompt)));
  const ids = {
    eventId: turn.eventId,
    projectId: input.projectId,
    deviceId: input.deviceId,
    runtime,
    ...(tainted ? { tainted: true } : {}),
  };

  const refuse = async (code: WorkZoneProposalRefusal): Promise<AgentChannelWorkZoneProposeResponse> => {
    await core.audit.record(tx, {
      action: "work_zone.proposal_refused",
      resourceType: "agent",
      resourceId: turn.agentId,
      result: "denied",
      actorKind: "agent",
      actorId: turn.agentId,
      agentId: turn.agentId,
      userId: human,
      clientKind: "agent",
      metadata: { reason: code, ...ids, promptChars: prompt.length },
    });
    return { refused: code };
  };

  if (!(await mayCreate(tx, perms, human))) return refuse("not_allowed");
  // A bot never changes session settings by prompt (D-13, P-08): checked on the trimmed prompt.
  if (prompt === "" || isSessionCommand(prompt, runtime)) return refuse("prompt_not_allowed");
  const [found] = await tx
    .select({ p: projects, d: devices })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(
      and(
        eq(projects.kind, "folder"),
        isNull(projects.folderPreparationId),
        eq(projects.id, input.projectId),
      ),
    )
    .limit(1);
  if (!found || found.p.removedAt !== null || found.p.deviceId !== input.deviceId) {
    return refuse("project_not_found");
  }
  const d = found.d;
  if (!(await mayUse(tx, perms, human, d, found.p.id))) return refuse("device_not_shared");
  // D-13 (P-12): a repository of a team project the human is not in reads as missing.
  if (!(await mayOpenRepoProject(tx, perms, human, found.p.id))) return refuse("project_not_found");
  if (d.status !== "online") return refuse("device_offline");
  // 07.18 (D-15, PD-17): a ready pool account counts as available, as it does for a person's start.
  if ((await availableRuntimes(tx, d)).get(runtime) !== true) return refuse("runtime_unavailable");

  // Serialise this bot's proposals for this human: the retry and the cap below are exact under concurrency.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`work_zone:proposals:${turn.agentId}:${human}`}, 0))`,
  );
  const promptSha256 = sha256Hex(prompt);
  // ADR-0154: one live card per project for this person in this chat. A retry of the same call gets its own proposal back
  // whatever became of it; a later turn gets the one still waiting (or, for the very same prompt, the one that started
  // today), unless the bot says the person asked for another.
  const live = sql`((${approvalRequests.status} = 'pending' and ${approvalRequests.expiresAt} > now())
    or ${approvalRequests.status} = 'approved')`;
  const samePrompt = eq(workZoneProposals.promptSha256, promptSha256);
  const [same] = await tx
    .select({
      approvalId: approvalRequests.id,
      status: approvalRequests.status,
      expired: sql<boolean>`${approvalRequests.expiresAt} <= now()`,
      samePrompt: sql<boolean>`${samePrompt}`,
    })
    .from(workZoneProposals)
    .innerJoin(
      approvalRequests,
      and(
        eq(approvalRequests.resourceId, workZoneProposals.id),
        eq(approvalRequests.kind, WORK_ZONE_START_KIND),
      ),
    )
    .where(
      and(
        eq(workZoneProposals.agentId, turn.agentId),
        eq(workZoneProposals.requestedForUserId, human),
        eq(workZoneProposals.projectId, input.projectId),
        eq(workZoneProposals.deviceId, input.deviceId),
        or(
          and(eq(workZoneProposals.eventId, turn.eventId), samePrompt),
          ...(input.another
            ? []
            : [
                and(
                  ne(workZoneProposals.eventId, turn.eventId),
                  eq(workZoneProposals.conversationId, turn.conversationId),
                  eq(workZoneProposals.runtime, runtime),
                  or(
                    live,
                    and(
                      samePrompt,
                      eq(approvalRequests.status, "applied"),
                      sql`${approvalRequests.appliedAt} > now() - interval '24 hours'`,
                    ),
                  ),
                ),
              ]),
        ),
      ),
    )
    // The same call first, then the same prompt, then the newest.
    .orderBy(
      sql`(${workZoneProposals.eventId} = ${turn.eventId}) desc, (${samePrompt}) desc`,
      desc(workZoneProposals.createdAt),
    )
    .limit(1);
  const stateNow = async (approvalId: string): Promise<WorkZoneProposalState> => {
    const [row] = await tx
      .select({
        status: approvalRequests.status,
        expired: sql<boolean>`${approvalRequests.expiresAt} <= now()`,
      })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalId));
    return row ? stateOf(row) : "failed";
  };
  if (same) {
    // ADR-0150: the person's message may start the card that waits. With other instructions it is not surely about it.
    if (same.status === "pending" && !same.expired) {
      if (same.samePrompt) await deps.approvals.consentPending(tx, same.approvalId);
      else reportConsent({ card: "waiting" });
    }
    return { approvalId: same.approvalId, created: false, state: await stateNow(same.approvalId) };
  }

  const [pending] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, WORK_ZONE_START_KIND),
        eq(approvalRequests.requestedByAgentId, turn.agentId),
        eq(approvalRequests.requestedForUserId, human),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt} > now()`,
      ),
    );
  if ((pending?.n ?? 0) >= WORK_ZONE_PROPOSAL_LIMITS.pendingPerRequester) return refuse("too_many_pending");

  // The card replies to the human's message, in its thread when it has one.
  const [asked] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  const [proposal] = await tx
    .insert(workZoneProposals)
    .values({
      organizationId: tenantOf(tx).organizationId,
      agentId: turn.agentId,
      requestedForUserId: human,
      conversationId: turn.conversationId,
      threadRootMessageId: asked?.threadId ?? null,
      eventId: turn.eventId,
      projectId: input.projectId,
      deviceId: input.deviceId,
      runtime,
      prompt,
      promptSha256,
      tainted,
      startReview: [...(consentScope()?.checked?.reasons ?? [])],
    })
    .returning({ id: workZoneProposals.id });
  if (!proposal) throw new Error("work zone proposal insert returned no row");
  const { id: approvalId } = await deps.approvals.request(tx, {
    kind: WORK_ZONE_START_KIND,
    resourceId: proposal.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: human,
    eventId: turn.eventId,
    card: {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      inReplyToMessageId: turn.messageId,
      threadRootMessageId: asked?.threadId ?? null,
    },
  });
  await core.audit.record(tx, {
    action: "work_zone.proposed",
    resourceType: WORK_ZONE_PROPOSAL_RESOURCE,
    resourceId: proposal.id,
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: human,
    clientKind: "agent",
    deviceId: input.deviceId,
    metadata: { proposalId: proposal.id, approvalId, ...ids, promptChars: prompt.length },
  });
  return { approvalId, created: true, state: await stateNow(approvalId) };
}

/** D-13: whether `userId` has access to the team project repository `projectId` is linked to (true when personal). */
export async function mayOpenRepoProject(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const [link] = await tx
    .select({ id: orgUnits.id, path: orgUnits.path })
    .from(workProjectRepos)
    .innerJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
    .where(eq(workProjectRepos.projectId, projectId))
    .limit(1);
  if (!link) return true;
  const facts = await projectFacts(tx, userId, link);
  return (await perms.decide(tx, { kind: "user", userId }, "work_session.read", facts)).allowed;
}

// ---------------------------------------------------------------- the project list

/**
 * `ocw_work_zone_projects`: the projects the turn's human may start a session on (`work_session.create`, then
 * `device.use` per device), with each device's online state and installed runtimes. Names and ids only: a project's
 * host path never leaves its device (principle 7). Removed projects and revoked devices are left out.
 */
export async function listProposableProjects(
  tx: Tx,
  deps: Pick<WorkZoneProposalDeps, "perms">,
  p: { turn: Pick<AgentTurnRow, "userId"> },
): Promise<AgentChannelWorkZoneProjectsResponse> {
  const human = p.turn.userId;
  if (!(await mayCreate(tx, deps.perms, human))) return { projects: [] };
  const rows = await tx
    .select({ p: projects, d: devices, unitId: orgUnits.id, unitPath: orgUnits.path })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
    .leftJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
    .where(
      and(
        eq(projects.kind, "folder"),
        isNull(projects.folderPreparationId),
        isNull(projects.removedAt),
        isNull(devices.revokedAt),
      ),
    )
    .orderBy(asc(devices.name), asc(projects.name), asc(projects.id));
  const access = await loadDeviceAccess(tx, human);
  const usable = new Map<string, boolean>();
  const inProject = new Map<string, boolean>();
  const runtimesReady = new Map<string, Map<RuntimeId, boolean>>();
  const out: AgentChannelWorkZoneProjectsResponse["projects"] = [];
  for (const { p: project, d, unitId, unitPath } of rows) {
    if (out.length >= MAX_PROJECTS) break;
    // ADR-0127: a folder shared on its own is usable without its device.
    const scope = access.grantedDevices.has(d.id) ? project.id : d.id;
    let may = usable.get(scope);
    if (may === undefined) {
      may = (
        await deps.perms.decide(
          tx,
          { kind: "user", userId: human },
          "device.use",
          deviceFacts(d, human, access.onProject(project.id)),
        )
      ).allowed;
      usable.set(scope, may);
    }
    if (!may) continue;
    // D-13 (P-12): a team project's repository only for a human with project access (the resolver decides).
    if (unitId !== null && unitPath !== null) {
      let open = inProject.get(unitId);
      if (open === undefined) {
        open = (
          await deps.perms.decide(
            tx,
            { kind: "user", userId: human },
            "work_session.read",
            await projectFacts(tx, human, { id: unitId, path: unitPath }),
          )
        ).allowed;
        inProject.set(unitId, open);
      }
      if (!open) continue;
    }
    let ready = runtimesReady.get(d.id);
    if (ready === undefined) {
      ready = await availableRuntimes(tx, d);
      runtimesReady.set(d.id, ready);
    }
    out.push({
      projectId: project.id,
      name: project.name.slice(0, 200),
      device: { id: d.id, name: d.name.slice(0, 120), online: d.status === "online" },
      runtimes: runtimesOf(d)
        .filter((r) => r.installed)
        .slice(0, 4)
        .map((r) => ({ id: r.id, label: RUNTIME_LABEL[r.id], available: ready.get(r.id) === true })),
    });
  }
  return { projects: out };
}
