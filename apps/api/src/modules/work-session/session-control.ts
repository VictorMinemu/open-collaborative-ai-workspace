import {
  type AgentChannelWorkZoneControl,
  type AgentChannelWorkZoneControlResponse,
  type AgentChannelWorkZoneSessions,
  type AgentChannelWorkZoneSessionsResponse,
  type ApprovalField,
  BUILTIN_TOOLS,
  canonicalJson,
  hasInvisible,
  type ManagedWorkSession,
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_RANK,
  type Permission,
  type PermissionMode,
  redactSecrets,
  type SessionSettingsPatch,
  scrubHostPaths,
  WORK_ZONE_CHANGE_KIND,
  WORK_ZONE_CONTROL_LIMITS,
  WORK_ZONE_PROPOSAL_LIMITS,
  type WorkSession,
  WorkZoneChange,
  type WorkZoneChangeText,
  type WorkZoneOperation,
} from "@ocw/contracts";
import {
  approvalRequests,
  devices,
  messages,
  projects,
  type Tx,
  tenantOf,
  withSavepoint,
  workApprovals,
  workPrompts,
  workSessions,
  workZoneProposals,
} from "@ocw/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import { agentFacts, findAgent } from "../agent";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import type { DeviceHub } from "../device";
import { AuthzDeniedError, agentResource, type PermissionService } from "../organization";
import { sessionAdmission } from "./admission";
import { readBotWorkSession } from "./bot-read";
import { browserApproverRule, browserRequestOf, isBrowserRequest } from "./browser-grant";
import { followWorkSession } from "./chat-follow";
import { loadControlsContext } from "./context";
import {
  archiveWorkSession,
  assertNotSlashCommand,
  submitWorkPrompt,
  type WorkSessionControllerDeps,
} from "./controller";
import { buildSessionControls, decideSettings, pickSettings, requestedSettings } from "./controls";
import { sessionFacts } from "./facts";
import { attempt, lockPromptOperation } from "./prompt-identity";
import { TAINTED_PROPOSAL_NOTICE, WORK_ZONE_PROPOSAL_RESOURCE } from "./proposals";
import { changePrompt, mayJump, promptChoices, queuedPromptById } from "./queue-order";
import { applyTitle } from "./rename";
import type { SessionRow, StoredApprovalRequest, WorkSessionService } from "./service";
import { changeSettings } from "./settings-change";
import { settingsDenied } from "./settings-denied";
import { applySettled } from "./settle";
import { isSessionCommand } from "./start";

/**
 * ADR-0129: a personal agent finds, reads and governs its owner's existing Work Zone sessions from their private chat.
 *
 * The person is always the turn's owner (the route checked it), and every right is theirs, decided on the session's own
 * facts when the agent asks and again when the change is applied. A change is one `work_zone.change` approval bound to
 * what the agent saw (the running turn, a prompt's version, the previous title and settings) and applied by the code
 * behind the Work Zone's own buttons. Only stopping the owner's own turn is immediate, and never after outside content.
 *
 * The agent never raises a session's permission mode, never runs a slash command and never reaches a private folder's
 * session. ADR-0160: it carries the person's answer to a runtime approval, once, when they read that exact request.
 * Session text is redacted, and audits carry ids and codes only.
 */

export interface SessionControlDeps {
  core: Core;
  perms: PermissionService;
  svc: WorkSessionService;
  hub: DeviceHub;
  approvals: Pick<ApprovalService, "register" | "request" | "consentPending">;
}

/** The delivered turn, already checked by the route: its owner's, in their private chat. */
export interface ControlTurn {
  eventId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  messageId: string | null;
}

export interface WorkSessionControl {
  sessions(
    tx: Tx,
    turn: ControlTurn,
    input: AgentChannelWorkZoneSessions,
  ): Promise<AgentChannelWorkZoneSessionsResponse>;
  control(
    tx: Tx,
    turn: ControlTurn,
    input: AgentChannelWorkZoneControl,
    tainted: boolean,
  ): Promise<AgentChannelWorkZoneControlResponse>;
}

const L = WORK_ZONE_CONTROL_LIMITS;
const GONE = "This proposal is no longer available";
const RIGHTS = [
  "work_session.prompt",
  "work_session.steer",
  "work_session.queue",
  "work_session.reorder_queue",
  "work_session.cancel",
  "work_session.interrupt",
  "work_session.configure",
  "work_session.archive",
  "work_session.approve",
] as const satisfies readonly Permission[];

const SettingsShape = z.record(z.string(), z.unknown());
/** What is stored: the change, and the state it was proposed on. */
const Stored = z.strictObject({
  change: WorkZoneChange,
  bound: z.strictObject({
    turn: z.strictObject({ promptId: z.uuid(), attemptId: z.uuid() }).optional(),
    /** The waiting prompt's text, the title or the state the change replaces. */
    current: z.string().optional(),
    settings: SettingsShape.optional(),
  }),
});
type Stored = z.infer<typeof Stored>;

const SENTENCES: Record<string, string> = {
  not_found: "That session is not available to this person. List the sessions again.",
  not_allowed: "This person cannot make that change to this session.",
  session_archived: "This session is archived.",
  session_ended: "This session already ended. Send it a prompt to start it again.",
  not_running: "Nothing is running in this session.",
  turn_changed: "The running turn changed. Read the session again.",
  version_conflict: "The session changed. Read it again before proposing a change.",
  prompt_not_queued: "That prompt is not waiting any more. Read the session again.",
  prompt_not_editable:
    "Only the person who wrote a waiting prompt can change it. Propose a new prompt instead.",
  slash_command: "Session commands cannot be sent as a prompt. Use the matching action, or the Work Zone.",
  protected_text:
    "The text contains a possible secret or a hidden character. The person can do this in the Work Zone.",
  mode_not_raised:
    "An agent cannot raise a session's permission mode. The person can do it in the Work Zone.",
  settings_unavailable: "That setting is not available for this session. Read it for the choices.",
  no_change: "The session is already like that.",
  approval_closed: "The session no longer waits for that answer. Read it again.",
  approval_not_yours: "Only the person the browser runs for can answer that request, in the session.",
  host_admission_required: "The owner of the device has to allow this session first.",
  interrupt_pending: "This turn already has a stop request.",
  interrupt_unsupported: "This device cannot stop a running turn.",
  too_many_pending:
    "Too many session changes are waiting for a decision. Ask the person to review them first.",
  already_decided: "This proposal is closed. Read the session before asking again.",
  tainted:
    "Outside content was read in this turn, so a person's own prompt cannot be rewritten. Propose a new prompt.",
};
type Refused = { ok: false; code: string; sentence: string };
const refused = (code: string): Refused => ({
  ok: false,
  code,
  sentence: SENTENCES[code] ?? "The session cannot take this change now. Read it again.",
});

/** The code of a refusal of the shared Work Zone code: a denied right is always `not_allowed`. */
function codeOf(err: unknown): string {
  if (err instanceof AuthzDeniedError || (err instanceof HttpError && err.statusCode === 403))
    return "not_allowed";
  if (!(err instanceof HttpError)) throw err;
  return err.code === "queue_conflict" ? "version_conflict" : err.code.slice(0, 64);
}

const unsafe = (text: string) => hasInvisible(text) || redactSecrets(text) !== text;
/** Text of a session as the agent may read it. */
const clean = (text: string, max: number) => scrubHostPaths(redactSecrets(text)).slice(0, max);
const isRunning = (s: Pick<WorkSession, "status">) =>
  s.status === "running" || s.status === "waiting_approval";
const hasEnded = (s: Pick<WorkSession, "status">) => s.status === "failed" || s.status === "completed";

const VERB: Record<WorkZoneOperation, string> = {
  prompt: "Send a prompt to",
  interrupt: "Stop the turn in",
  edit_prompt: "Edit a waiting prompt in",
  cancel_prompt: "Cancel a waiting prompt in",
  run_next: "Run a waiting prompt next in",
  answer_approval: "Allow a request of",
  settings: "Change the settings of",
  rename: "Rename",
  settle: "Settle",
  reopen: "Move back to active",
  archive: "Archive",
};
const DELIVERY = {
  queue: "Now if the session is idle, otherwise after the running turn",
  steer: "Into the running turn",
  interrupt: "Stops the running turn and runs next",
} as const;
const EFFECT: Partial<Record<WorkZoneOperation, string>> = {
  interrupt: "The running turn stops. Its pending approvals close.",
  archive: "The session stops, its waiting prompts are cancelled and it leaves the list.",
};
const SETTING_LABEL = {
  model: "Model",
  effort: "Effort",
  contextWindow: "Context window",
  fastMode: "Fast mode",
  permissionMode: "Permission mode",
} as const;

function settingValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "Default";
  if (key === "permissionMode") return PERMISSION_MODE_LABELS[value as PermissionMode] ?? String(value);
  if (key === "fastMode") return value ? "On" : "Off";
  return String(value).slice(0, 200);
}

const settingsOf = (c: WorkZoneChange): SessionSettingsPatch =>
  c.action === "settings"
    ? pickSettings(
        c,
        Object.keys(SETTING_LABEL).filter((k) => c[k as keyof typeof c] !== undefined),
      )
    : {};

const textOf = ({ change: c, bound }: Stored): WorkZoneChangeText => ({
  action: c.action,
  ...(bound.current !== undefined ? { current: bound.current } : {}),
  ...("text" in c ? { proposed: c.text } : c.action === "rename" ? { proposed: c.title } : {}),
});

/** The rights one change needs, beside reading the session. The shared code decides the rest at apply. */
function rightsFor(c: WorkZoneChange): readonly Permission[] {
  switch (c.action) {
    case "prompt":
      return c.delivery === "steer"
        ? ["work_session.prompt", "work_session.steer"]
        : c.delivery === "interrupt"
          ? [
              "work_session.prompt",
              "work_session.interrupt",
              "work_session.queue",
              "work_session.reorder_queue",
            ]
          : ["work_session.prompt"];
    case "edit_prompt":
      return ["work_session.prompt", "work_session.queue"];
    case "cancel_prompt":
      return ["work_session.prompt", "work_session.queue", "work_session.cancel"];
    case "run_next":
      return ["work_session.prompt", "work_session.queue", "work_session.reorder_queue"];
    case "answer_approval":
      return ["work_session.approve"];
    case "interrupt":
      return ["work_session.interrupt"];
    case "archive":
      return ["work_session.archive"];
    default:
      return ["work_session.configure"];
  }
}

/** The person's right on one session, or on one queued message of it. */
type Can = (permission: Permission, queuedPrompt?: "own" | "other") => Promise<boolean>;

export function createSessionControl(deps: SessionControlDeps): WorkSessionControl {
  const { core, perms, svc, hub } = deps;
  const controller: WorkSessionControllerDeps = { core, svc, startDeps: { core, perms, svc, hub } };

  /** Still the owner's own enabled agent, and still allowed the tool. */
  async function agentAllowed(tx: Tx, userId: string, agentId: string): Promise<boolean> {
    const bot = await findAgent(tx, agentId);
    if (bot?.scope !== "personal" || bot.ownerUserId !== userId || bot.status === "disabled" || bot.deletedAt)
      return false;
    const resource = agentResource(agentFacts(bot), userId);
    return (
      (await perms.decide(tx, { kind: "user", userId }, "bot.read", resource)).allowed &&
      (
        await perms.decide(tx, { kind: "agent", agentId, onBehalfOfUserId: userId }, "bot.tool.use", {
          ...resource,
          tool: BUILTIN_TOOLS.workZoneControl,
        })
      ).allowed
    );
  }

  /** The session as this person may read it, with their other rights on it; null = it does not exist for them. */
  async function open(tx: Tx, userId: string, id: string, lock = false) {
    const s = lock
      ? await svc.lock(tx, id)
      : ((await tx.select().from(workSessions).where(eq(workSessions.id, id)).limit(1))[0] ?? null);
    if (!s || s.folderPreparationId) return null;
    const facts = await sessionFacts(tx, userId, s);
    const can: Can = async (p, queuedPrompt) =>
      (await perms.decide(tx, { kind: "user", userId }, p, queuedPrompt ? { ...facts, queuedPrompt } : facts))
        .allowed;
    return (await can("work_session.read")) ? { s, can } : null;
  }

  async function rightsOf(can: Can, queuedPrompt?: "own" | "other"): Promise<Permission[]> {
    const out: Permission[] = [];
    for (const p of RIGHTS) if (await can(p, queuedPrompt)) out.push(p);
    return out;
  }

  /** Every right the change needs, asked about the very message it is for (ADR-0176). */
  async function allowed(tx: Tx, userId: string, { s, can }: { s: SessionRow; can: Can }, c: WorkZoneChange) {
    const whose = "promptId" in c ? await queuedPromptById(tx, s.id, c.promptId, userId) : undefined;
    for (const right of rightsFor(c)) if (!(await can(right, whose))) return false;
    return true;
  }

  async function runningTurn(tx: Tx, s: SessionRow) {
    const [row] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "running"),
          isNull(workPrompts.steeredInto),
        ),
      )
      .limit(1);
    const attemptId = row && attempt(row);
    return row && attemptId ? { promptId: row.id, attemptId } : null;
  }

  /**
   * The pending request this person may answer now, by the rules of the Work Zone's own buttons: their right on the
   * very tool it asks for, whose browser it is, and what the device's owner allows.
   */
  async function answerable(
    tx: Tx,
    userId: string,
    s: SessionRow,
    c: { approvalId: string; decision: "once" | "deny" },
    lock = false,
  ): Promise<{ ok: true; approval: typeof workApprovals.$inferSelect } | { ok: false; code: string }> {
    const row = tx
      .select()
      .from(workApprovals)
      .where(and(eq(workApprovals.id, c.approvalId), eq(workApprovals.workSessionId, s.id)));
    // Only under the session's lock, the order of its other writers.
    const [approval] = lock ? await row.for("update") : await row;
    if (approval?.status !== "pending") return { ok: false, code: "approval_closed" };
    const facts = await sessionFacts(tx, userId, s, approval.request.tool);
    if (!(await perms.decide(tx, { kind: "user", userId }, "work_session.approve", facts)).allowed)
      return { ok: false, code: "not_allowed" };
    const approver = await browserApproverRule(tx, s, approval.request);
    if (approver !== "approve_permission" && approver.only !== userId)
      return { ok: false, code: "approval_not_yours" };
    if (c.decision !== "deny" && (await sessionAdmission(tx, perms, s, userId)) !== "allowed")
      return { ok: false, code: "host_admission_required" };
    return { ok: true, approval };
  }
  type Request = StoredApprovalRequest;
  const rawRequest = (r: Request) => r.summary.trim() || r.tool;
  /** What the session asks for, as the person reads it. */
  const requestText = (r: Request) => scrubHostPaths(redactSecrets(rawRequest(r)));
  /**
   * Whether the text says all of it. A runtime shortens long commands and arguments with an ellipsis, names a few files
   * of many and cuts a long plan without a mark. A site or a file outside the text is only on the card. `.` is the
   * project's own folder.
   */
  const saysAll = (r: Request) => {
    const text = rawRequest(r);
    return (
      !isBrowserRequest(r) &&
      !/…|\(\+\d+ more\)/u.test(text) &&
      r.tool !== "ExitPlanMode" &&
      r.paths.every((p) => p === "." || text.split(/[\s,"'`]+/u).includes(p))
    );
  };
  const filesOf = (r: Request) => r.paths.join(", ");
  /** Something the card cannot show as it is: masked, left out or invisible, or longer than its place. */
  const concealed = (r: Request) => {
    const all = [rawRequest(r), r.tool, ...r.paths];
    return (
      r.pathsLeftOut === true ||
      requestText(r) !== rawRequest(r) ||
      all.some((v) => hasInvisible(v) || /\[REDACTED|<path>|<outside/iu.test(v)) ||
      r.tool.length > 100 ||
      filesOf(r).length > 500
    );
  };

  function item(w: WorkSession, userId: string): ManagedWorkSession {
    return {
      workSessionId: w.id,
      title: clean(w.title, 200),
      project: clean(w.projectName, 200),
      device: { name: clean(w.deviceName, 200), online: w.deviceOnline },
      runtime: w.runtime,
      model: w.model === null ? null : w.model.slice(0, 200),
      permissionMode: w.permissionMode,
      status: w.status,
      settled: !!w.settledAt,
      mine: w.createdBy === userId,
      queued: w.queuedCount,
      pendingApprovals: w.pendingApprovals,
      runningSince: w.runningSince ?? null,
      updatedAt: w.updatedAt,
    };
  }

  async function list(
    tx: Tx,
    userId: string,
    q: { search?: string | undefined; archived?: boolean | undefined },
  ): Promise<AgentChannelWorkZoneSessionsResponse> {
    const rows = await svc.readableSessions(
      tx,
      userId,
      and(
        q.archived ? eq(workSessions.status, "archived") : ne(workSessions.status, "archived"),
        isNull(workSessions.folderPreparationId),
      ),
    );
    const needle = q.search?.toLocaleLowerCase();
    const sessions: ManagedWorkSession[] = [];
    for (const { dto, facts } of rows) {
      const shown = item(dto, userId);
      if (
        needle &&
        ![shown.title, shown.project, shown.device.name].some((t) => t.toLocaleLowerCase().includes(needle))
      )
        continue;
      if (!(await perms.decide(tx, { kind: "user", userId }, "work_session.read", facts)).allowed) continue;
      if (sessions.length === L.sessions) return { ok: true, action: "list", sessions, more: true };
      sessions.push(shown);
    }
    return { ok: true, action: "list", sessions, more: false };
  }

  async function get(
    tx: Tx,
    userId: string,
    id: string,
    cursor: number | undefined,
  ): Promise<AgentChannelWorkZoneSessionsResponse> {
    const found = await open(tx, userId, id);
    const w = found && (await svc.session(tx, id));
    if (!found || !w) return refused("not_found");
    const { s, can } = found;
    const rights = await rightsOf(can);
    const has = (p: Permission) => rights.includes(p);
    const live = w.status !== "archived";
    const waiting = (await svc.prompts(tx, id, userId)).filter(
      (p) => !p.steeredInto && (p.status === "queued" || p.status === "dispatched" || p.status === "running"),
    );
    const choices = await promptChoices(tx, w, waiting, userId, rights, {
      own: await rightsOf(can, "own"),
      other: await rightsOf(can, "other"),
    });
    const prompts = waiting.slice(0, L.prompts).map((p) => {
      const c = choices[p.id];
      return {
        promptId: p.id,
        version: p.version ?? 1,
        status: p.status as "queued" | "dispatched" | "running",
        author: clean(p.authorAgent?.displayName ?? p.authorName ?? "Former member", 200),
        text: clean(p.body, L.promptExcerpt),
        runNext: p.runNext === true,
        can: [
          ...(c?.edit ? (["edit_prompt"] as const) : []),
          ...(c?.cancel ? (["cancel_prompt"] as const) : []),
          ...(c?.runNext && !p.runNext ? (["run_next"] as const) : []),
        ],
      };
    });
    const offered = new Set(prompts.flatMap((p) => p.can));
    const configure = live && has("work_session.configure");
    const operations: Array<[WorkZoneOperation, boolean]> = [
      [
        "prompt",
        live &&
          has("work_session.prompt") &&
          (!isRunning(w) || has("work_session.queue") || has("work_session.steer")),
      ],
      ["interrupt", isRunning(w) && has("work_session.interrupt")],
      ["edit_prompt", offered.has("edit_prompt")],
      ["cancel_prompt", offered.has("cancel_prompt")],
      ["run_next", offered.has("run_next")],
      ["answer_approval", w.pendingApprovals > 0 && has("work_session.approve")],
      ["settings", configure],
      ["rename", configure],
      ["settle", configure && !hasEnded(w) && !w.settledAt],
      ["reopen", configure && !hasEnded(w) && !!w.settledAt],
      ["archive", live && has("work_session.archive")],
    ];
    const loaded = configure
      ? await loadControlsContext(tx, perms, {
          deviceId: s.deviceId,
          runtime: s.runtime,
          userId,
          inSession: true,
          projectId: s.projectId,
        })
      : null;
    const controls = loaded && buildSessionControls(w, loaded.ctx);
    const requested = requestedSettings(s);
    const read = await readBotWorkSession(
      tx,
      { core, perms },
      { session: s, sponsorUserId: userId, ...(cursor === undefined ? {} : { cursor }) },
    );
    return {
      ok: true,
      action: "get",
      session: item(w, userId),
      can: operations.flatMap(([name, allowed]) => (allowed ? [name] : [])),
      settings: {
        effort: requested.effort ?? null,
        contextWindow: Number(requested.contextWindow) || null,
        fastMode: requested.fastMode === true,
        pending: s.settingsPending,
        models: (controls?.models ?? [])
          .filter((m) => m.available)
          .slice(0, L.models)
          .map((m) => ({
            id: m.id.slice(0, 200),
            name: m.displayName.slice(0, 200),
            efforts: m.efforts.filter((e) => e.available).map((e) => e.value),
          })),
        permissionModes: (controls?.permissionModes ?? [])
          .filter((m) => m.available && notRaised(s, m.value))
          .map((m) => m.value),
      },
      prompts,
      morePrompts: waiting.length > prompts.length,
      read: {
        output: {
          ...read.output,
          texts: read.output.texts.map((t) => ({ ...t, text: scrubHostPaths(t.text) })),
        },
        tools: read.tools.map((t) => ({ ...t, summary: scrubHostPaths(t.summary) })),
        changes: read.changes,
        approvals: read.approvals.map((a) => ({ ...a, summary: scrubHostPaths(a.summary) })),
        error: read.error === null ? null : scrubHostPaths(read.error),
        cursor: read.cursor,
      },
    };
  }

  const notRaised = (s: SessionRow, mode: PermissionMode) =>
    mode !== "fullAccess" && PERMISSION_MODE_RANK[mode] <= PERMISSION_MODE_RANK[s.permissionMode];

  /** What the change is bound to on the session as it is now, or why it cannot be proposed. */
  async function bind(
    tx: Tx,
    userId: string,
    { s, can }: { s: SessionRow; can: Can },
    c: WorkZoneChange,
    tainted: boolean,
  ): Promise<{ ok: true; bound: Stored["bound"] } | Refused> {
    if (s.status === "archived") return refused("session_archived");
    switch (c.action) {
      case "prompt": {
        if (unsafe(c.text)) return refused("protected_text");
        if (isSessionCommand(c.text, s.runtime)) return refused("slash_command");
        if (c.delivery === "queue")
          // Behind a running turn it waits, which is a right of its own.
          return isRunning(s) && !(await can("work_session.queue"))
            ? refused("not_allowed")
            : { ok: true, bound: {} };
        const turn = isRunning(s) ? await runningTurn(tx, s) : null;
        return turn ? { ok: true, bound: { turn } } : refused("not_running");
      }
      case "interrupt": {
        const turn = isRunning(s) ? await runningTurn(tx, s) : null;
        return turn ? { ok: true, bound: { turn } } : refused("not_running");
      }
      case "edit_prompt":
      case "cancel_prompt":
      case "run_next": {
        const [p] = await tx
          .select()
          .from(workPrompts)
          .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.id, c.promptId)))
          .limit(1);
        if (p?.status !== "queued" || p.steeredInto) return refused("prompt_not_queued");
        if (p.version !== c.expectedVersion) return refused("version_conflict");
        if (c.action === "run_next" && p.runNext) return refused("no_change");
        if (c.action === "run_next" && !(await mayJump(tx, svc, s, userId))) return refused("not_allowed");
        if (c.action === "edit_prompt") {
          // Its author stays the person, so text written after outside content never goes under their name unmarked.
          if (tainted) return refused("tainted");
          if (p.authorUserId !== userId || p.authorAgentId || p.proposedByAgentId || p.sourceSessionId)
            return refused("prompt_not_editable");
          if (unsafe(c.text)) return refused("protected_text");
          if (isSessionCommand(c.text, s.runtime)) return refused("slash_command");
          if (c.text === p.body) return refused("no_change");
        }
        return { ok: true, bound: { current: p.body } };
      }
      case "answer_approval": {
        const found = await answerable(tx, userId, s, c);
        if (!found.ok) return refused(found.code);
        // What a card or the chat cannot show whole is answered where it is.
        const current = requestText(found.approval.request);
        const hidden = c.decision === "once" && concealed(found.approval.request);
        if (hidden || hasInvisible(current) || current.length > WORK_ZONE_PROPOSAL_LIMITS.promptChars)
          return refused("protected_text");
        return { ok: true, bound: { current } };
      }
      case "settings": {
        const patch = settingsOf(c);
        if (patch.permissionMode && !notRaised(s, patch.permissionMode)) return refused("mode_not_raised");
        const loaded = await loadControlsContext(tx, perms, {
          deviceId: s.deviceId,
          runtime: s.runtime,
          userId,
          inSession: true,
          projectId: s.projectId,
        });
        if (!loaded) return refused("not_found");
        const current = requestedSettings(s);
        const decided = decideSettings(current, patch, s.runtime, loaded.ctx);
        if (!decided.ok)
          return {
            ...refused("settings_unavailable"),
            sentence: settingsDenied(decided.field, decided.reason).message.slice(0, 500),
          };
        if (decided.changed.length === 0) return refused("no_change");
        return { ok: true, bound: { settings: pickSettings(current, Object.keys(SETTING_LABEL)) } };
      }
      case "rename":
        if (unsafe(c.title)) return refused("protected_text");
        if (c.title === s.title) return refused("no_change");
        return { ok: true, bound: { current: s.title } };
      case "settle":
      case "reopen":
        if (hasEnded(s)) return refused("session_ended");
        if (!!s.settledAt === (c.action === "settle")) return refused("no_change");
        return { ok: true, bound: {} };
      default:
        return { ok: true, bound: {} };
    }
  }

  /** The approved change, by the code behind the Work Zone's own buttons. Throws their refusals. */
  async function perform(
    tx: Tx,
    p: {
      operationId: string;
      userId: string;
      agentId: string;
      tainted: boolean;
      stored: Stored;
      /** The proposal it comes from: the chat that hears how the prompt ends (ADR-0160). */
      origin?: typeof workZoneProposals.$inferSelect;
    },
  ): Promise<void> {
    const { change: c, bound } = p.stored;
    // The submission lock order: the operation, then the session.
    await lockPromptOperation(tx, p.operationId);
    const found = await open(tx, p.userId, c.workSessionId, true);
    if (!found) throw conflict(GONE, "not_found");
    const { s } = found;
    if (!(await allowed(tx, p.userId, found, c))) throw conflict("Permission changed.", "not_allowed");
    if (s.status === "archived") throw conflict("This session is archived", "session_archived");
    const actor = { userId: p.userId, organizationId: tenantOf(tx).organizationId, clientKind: null };
    const turn = bound.turn && {
      expectedActivePromptId: bound.turn.promptId,
      expectedAttemptId: bound.turn.attemptId,
    };
    switch (c.action) {
      case "prompt":
        await submitWorkPrompt(tx, controller, actor, s, c.text, {
          operationId: p.operationId,
          proposedByAgentId: p.agentId,
          ...(p.tainted ? { tainted: true } : {}),
          ...(c.delivery !== "queue" && turn
            ? {
                control: {
                  ...turn,
                  requestedMode: c.delivery,
                  // The change is bound to the turn itself; other people's queue edits do not void it.
                  expectedQueueRevision: s.queueRevision,
                },
              }
            : {}),
        });
        if (p.origin) await followWorkSession(tx, core, { ...p.origin, sessionId: s.id });
        return;
      case "interrupt":
        if (!turn) throw conflict("The running turn changed.", "turn_changed");
        await svc.interrupt(tx, s, p.userId, turn);
        return;
      case "edit_prompt":
      case "cancel_prompt":
      case "run_next":
        await changePrompt(
          tx,
          controller,
          actor,
          s,
          c.promptId,
          {
            operationId: p.operationId,
            expectedVersion: c.expectedVersion,
            expectedQueueRevision: s.queueRevision,
            ...(c.action === "edit_prompt"
              ? { body: c.text }
              : c.action === "run_next"
                ? { runNext: true }
                : { status: "cancelled" as const }),
          },
          assertNotSlashCommand,
          p.agentId,
        );
        return;
      case "answer_approval": {
        const found = await answerable(tx, p.userId, s, c, true);
        if (!found.ok) throw conflict("The request cannot be answered.", found.code);
        if (requestText(found.approval.request) !== bound.current)
          throw conflict("The request changed.", "version_conflict");
        if (!(await svc.decideApproval(tx, s, found.approval, p.userId, c.decision)))
          throw conflict("This request was already decided", "approval_closed");
        return;
      }
      case "settings": {
        const patch = settingsOf(c);
        const now = pickSettings(requestedSettings(s), Object.keys(SETTING_LABEL));
        if (canonicalJson(now) !== canonicalJson(bound.settings ?? {}))
          throw conflict("The settings changed.", "version_conflict");
        if (patch.permissionMode && !notRaised(s, patch.permissionMode))
          throw conflict("The mode cannot be raised.", "mode_not_raised");
        await changeSettings(
          tx,
          { core, perms, svc, hub },
          { userId: p.userId, clientKind: null },
          s,
          patch,
          "agent",
        );
        return;
      }
      case "rename":
        if (s.title !== bound.current) throw conflict("The title changed.", "version_conflict");
        await applyTitle(tx, { audit: core.audit, svc }, s, c.title, "user", {
          by: "user",
          userId: p.userId,
        });
        return;
      case "settle":
      case "reopen":
        if (hasEnded(s)) throw conflict("This session ended.", "session_ended");
        await applySettled(tx, { audit: core.audit, svc }, s, c.action === "settle", {
          by: "user",
          userId: p.userId,
        });
        return;
      case "archive":
        await archiveWorkSession(tx, controller, s);
    }
  }

  // -------------------------------------------------------------- the approval kind

  async function load(tx: Tx, row: ApprovalRow) {
    const [p] = await tx
      .select()
      .from(workZoneProposals)
      .where(eq(workZoneProposals.id, row.resourceId))
      .limit(1);
    const parsed = Stored.safeParse(p?.change);
    if (
      !p ||
      !parsed.success ||
      p.requestedForUserId !== row.requestedForUserId ||
      p.agentId !== row.requestedByAgentId ||
      p.workSessionId !== parsed.data.change.workSessionId
    )
      return null;
    return { p, stored: parsed.data, sessionId: parsed.data.change.workSessionId };
  }

  const requestOf = async (tx: Tx, c: { approvalId: string; workSessionId: string }) => {
    const [row] = await tx
      .select({ request: workApprovals.request })
      .from(workApprovals)
      .where(and(eq(workApprovals.id, c.approvalId), eq(workApprovals.workSessionId, c.workSessionId)));
    return row?.request as StoredApprovalRequest | undefined;
  };

  /** What the owner is shown: the change's exact text and, live, the session it is for. */
  async function describe(tx: Tx, row: ApprovalRow) {
    const data = await load(tx, row);
    const found = data && (await open(tx, data.p.requestedForUserId, data.sessionId));
    if (!data || !found) return null;
    const { change: c, bound } = data.stored;
    const [at] = await tx
      .select({ project: projects.name, device: devices.name })
      .from(projects)
      .innerJoin(devices, eq(devices.id, projects.deviceId))
      .where(eq(projects.id, found.s.projectId))
      .limit(1);
    const where = [at?.project, at?.device].filter(Boolean).join(" · ") || "Removed project";
    const text = textOf(data.stored);
    const fields: ApprovalField[] = [{ label: "Project", value: where.slice(0, 500) }];
    if (c.action === "prompt") fields.push({ label: "When", value: DELIVERY[c.delivery] });
    if (c.action === "answer_approval") {
      const request = await requestOf(tx, c);
      fields.push({ label: "Answer", value: c.decision === "once" ? "Allow this one time" : "Deny" });
      if (request) fields.push({ label: "Tool", value: clean(request.tool, 100) });
      if (request?.paths.length) fields.push({ label: "Files", value: clean(filesOf(request), 500) });
      const site = browserRequestOf(request?.browser);
      if (site) fields.push({ label: "Site", value: clean(site.origin, 200) });
    }
    const effect = EFFECT[c.action];
    const verb =
      c.action === "answer_approval" && c.decision === "deny" ? "Deny a request of" : VERB[c.action];
    if (effect) fields.push({ label: "Effect", value: effect });
    if (c.action === "settings")
      for (const [key, value] of Object.entries(settingsOf(c)))
        fields.push({
          label: SETTING_LABEL[key as keyof typeof SETTING_LABEL],
          value: `${settingValue(key, bound.settings?.[key])} → ${settingValue(key, value)}`,
        });
    return {
      ...data,
      text,
      fields,
      where,
      title: `${verb} “${found.s.title}”`.slice(0, 200),
    };
  }

  /** Approved in the chat only when it shows every word; after outside content always on the review. */
  const shownWhole = (t: Pick<WorkZoneChangeText, "current" | "proposed">) =>
    [t.current, t.proposed].every((v) => v === undefined || (v.trim() !== "" && v.length <= L.cardChars));

  const consentSessionOf = (s: SessionRow, change: WorkZoneChange) => ({
    id: s.id,
    // Running a waiting prompt next starts its text as sending one does.
    unattended:
      ("text" in change || change.action === "run_next") &&
      PERMISSION_MODE_RANK[s.permissionMode] >= PERMISSION_MODE_RANK.auto,
  });

  const TEXT_LABEL = (action: WorkZoneOperation, side: "current" | "proposed") =>
    action === "rename"
      ? side === "current"
        ? "Current title"
        : "New title"
      : action === "answer_approval"
        ? "The session asks"
        : side === "proposed"
          ? "Prompt"
          : action === "edit_prompt"
            ? "Current prompt"
            : "Waiting prompt";

  const kind: ApprovalKind = {
    kind: WORK_ZONE_CHANGE_KIND,
    mode: "server_apply",
    resourceType: WORK_ZONE_PROPOSAL_RESOURCE,
    ttlMs: L.pendingTtlMs,
    // ADR-0160: a yes to a request is theirs only when they just read the whole request. A no needs nothing.
    async consentText(tx, row) {
      const stored = (await load(tx, row))?.stored;
      // ADR-0171: the prompt this runs is on the card and not in the change. It is what they must have read.
      if (stored?.change.action === "run_next") return { text: stored.bound.current ?? null };
      if (stored?.change.action !== "answer_approval" || stored.change.decision !== "once") return null;
      const request = await requestOf(tx, stored.change);
      // Nobody read what the text leaves out.
      return { text: request && saysAll(request) ? (stored.bound.current ?? "") : "", verbatim: true };
    },
    // ADR-0171: the card cuts a long order; the person's yes may still be about all of it.
    async asCalled(tx, row) {
      const data = await load(tx, row);
      const found = data && (await open(tx, data.p.requestedForUserId, data.sessionId));
      if (!data || !found) return null;
      const { change } = data.stored;
      const { tainted } = data.p;
      const { current, proposed } = textOf(data.stored);
      // Written in a turn that read outside content: with no text for the person to have read, only the review decides.
      if (tainted && current === undefined && proposed === undefined) return null;
      const session = consentSessionOf(found.s, change);
      return {
        args: tainted ? { ...change, current } : change,
        session: { ...session, unattended: tainted || session.unattended },
      };
    },
    async sameAction(tx, row) {
      return (await load(tx, row))?.stored ?? [row.id];
    },
    async hashInput(tx, row) {
      const data = await load(tx, row);
      if (!data) throw conflict(GONE, "proposal_gone");
      return [data.p.id, data.p.requestedForUserId, data.p.tainted, sha256Hex(canonicalJson(data.stored))];
    },
    async canDecide(tx, userId, row) {
      if (row.requestedForUserId !== userId) return false;
      const data = await load(tx, row);
      return (
        !!data &&
        (await agentAllowed(tx, userId, data.p.agentId)) &&
        !!(await open(tx, userId, data.sessionId))
      );
    },
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async isPrivate() {
      return true;
    },
    async gone(tx, row) {
      const data = await load(tx, row);
      if (!data) return "proposal_gone";
      const bot = await findAgent(tx, data.p.agentId);
      return !bot || bot.deletedAt ? "bot_deleted" : null;
    },
    async view(tx, row) {
      const d = await describe(tx, row);
      if (!d) return { type: "fields", title: GONE, fields: [] };
      return {
        type: "fields",
        title: d.title,
        fields: d.p.tainted
          ? [...d.fields, { label: "Outside content", value: TAINTED_PROPOSAL_NOTICE }]
          : d.fields,
        sessionChange: d.text,
      };
    },
    async headline(tx, row) {
      const d = await describe(tx, row);
      return {
        title: d?.title ?? GONE,
        context: d ? d.where.slice(0, 120) : null,
        requester: "Personal agent",
        tags: [],
      };
    },
    async link(tx, row) {
      const data = await load(tx, row);
      if (!data) return { display: "summary", deviceId: null, resultRoute: null, blocked: null };
      return {
        display: !data.p.tainted && shownWhole(textOf(data.stored)) ? "exact" : "summary",
        deviceId: data.p.deviceId,
        resultRoute:
          row.status === "applied" && data.stored.change.action !== "archive"
            ? `/work-zone/${data.sessionId}`
            : null,
        blocked: null,
      };
    },
    async card(tx, row) {
      const d = await describe(tx, row);
      if (!d) throw conflict(GONE, "proposal_gone");
      const sides = (["current", "proposed"] as const).flatMap((side) => {
        const value = d.text[side];
        return value === undefined ? [] : [{ label: TEXT_LABEL(d.text.action, side), value }];
      });
      const whole = shownWhole(d.text);
      return {
        inlineDecision: whole && !d.p.tainted,
        card: {
          kind: "approval",
          title: d.title,
          status: "pending",
          summary: whole
            ? "Nothing changes until you approve it."
            : "Open the review to read the whole text.",
          fields: whole ? [...d.fields, ...sides] : d.fields,
          actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
          ...(d.p.tainted ? { notices: [{ tone: "warning" as const, text: TAINTED_PROPOSAL_NOTICE }] } : {}),
        },
      };
    },
    async apply(tx, row, { deciderUserId }) {
      const data = await load(tx, row);
      if (!data || deciderUserId !== data.p.requestedForUserId) return { ok: false, code: "proposal_gone" };
      if (!(await agentAllowed(tx, deciderUserId, data.p.agentId))) return { ok: false, code: "not_allowed" };
      try {
        await perform(tx, {
          operationId: row.id,
          userId: deciderUserId,
          agentId: data.p.agentId,
          tainted: data.p.tainted,
          stored: data.stored,
          origin: data.p,
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, code: codeOf(err) };
      }
    },
  };
  deps.approvals.register(kind);

  // -------------------------------------------------------------- the agent's calls

  async function audit(
    tx: Tx,
    turn: ControlTurn,
    s: SessionRow | null,
    p: { action: string; result: "success" | "denied"; metadata: Record<string, unknown> },
  ) {
    await core.audit.record(tx, {
      action: p.action,
      resourceType: "work_session",
      // A session this person cannot read is never named, only that the call was refused.
      resourceId: s?.id ?? null,
      ...(s ? { sessionId: s.id, deviceId: s.deviceId } : {}),
      result: p.result,
      actorKind: "agent",
      actorId: turn.agentId,
      agentId: turn.agentId,
      userId: turn.userId,
      clientKind: "agent",
      metadata: { eventId: turn.eventId, ...p.metadata },
    });
  }

  async function propose(
    tx: Tx,
    turn: ControlTurn,
    s: SessionRow,
    stored: Stored,
    tainted: boolean,
  ): Promise<{ approvalId: string } | Refused> {
    const { change } = stored;
    const consentSession = consentSessionOf(s, change);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`work_zone:changes:${turn.agentId}:${turn.userId}`}, 0))`,
    );
    // One request per (turn, change): a lost answer is retried onto the same card.
    const promptSha256 = sha256Hex(canonicalJson(change));
    const [same] = await tx
      .select({
        id: approvalRequests.id,
        status: approvalRequests.status,
        active: sql<boolean>`${approvalRequests.expiresAt} > now()`,
      })
      .from(workZoneProposals)
      .innerJoin(
        approvalRequests,
        and(
          eq(approvalRequests.resourceId, workZoneProposals.id),
          eq(approvalRequests.kind, WORK_ZONE_CHANGE_KIND),
        ),
      )
      .where(
        and(eq(workZoneProposals.eventId, turn.eventId), eq(workZoneProposals.promptSha256, promptSha256)),
      )
      .limit(1);
    if (same) {
      if (same.status !== "pending" || !same.active) return refused("already_decided");
      await deps.approvals.consentPending(tx, same.id, consentSession);
      return { approvalId: same.id };
    }
    const [pending] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.kind, WORK_ZONE_CHANGE_KIND),
          eq(approvalRequests.requestedByAgentId, turn.agentId),
          eq(approvalRequests.requestedForUserId, turn.userId),
          eq(approvalRequests.status, "pending"),
          sql`${approvalRequests.expiresAt} > now()`,
        ),
      );
    if ((pending?.n ?? 0) >= L.pending) return refused("too_many_pending");
    const [asked] = turn.messageId
      ? await tx
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.id, turn.messageId))
          .limit(1)
      : [];
    const [proposal] = await tx
      .insert(workZoneProposals)
      .values({
        organizationId: tenantOf(tx).organizationId,
        agentId: turn.agentId,
        requestedForUserId: turn.userId,
        conversationId: turn.conversationId,
        threadRootMessageId: asked?.threadId ?? null,
        eventId: turn.eventId,
        projectId: s.projectId,
        deviceId: s.deviceId,
        runtime: s.runtime,
        prompt: "text" in change ? change.text : change.action,
        promptSha256,
        workSessionId: s.id,
        change: stored,
        tainted,
      })
      .returning({ id: workZoneProposals.id });
    if (!proposal) throw new Error("work zone change insert returned no row");
    const { id } = await deps.approvals.request(tx, {
      kind: WORK_ZONE_CHANGE_KIND,
      resourceId: proposal.id,
      requestedByAgentId: turn.agentId,
      requestedForUserId: turn.userId,
      eventId: turn.eventId,
      card: {
        agentId: turn.agentId,
        conversationId: turn.conversationId,
        ...(turn.messageId ? { inReplyToMessageId: turn.messageId } : {}),
        threadRootMessageId: asked?.threadId ?? null,
      },
      consentSession,
    });
    return { approvalId: id };
  }

  return {
    async sessions(tx, turn, input) {
      if (tenantOf(tx).userId !== turn.userId) return refused("not_found");
      return input.action === "list"
        ? list(tx, turn.userId, input)
        : get(tx, turn.userId, input.workSessionId, input.cursor);
    },

    async control(tx, turn, input, tainted) {
      const { eventId: _event, agentId: _agent, ...asked } = input;
      const change = WorkZoneChange.parse(asked);
      const refuse = async (r: Refused, s: SessionRow | null) => {
        await audit(tx, turn, s, {
          action: "work_zone.change_refused",
          result: "denied",
          metadata: { change: change.action, reason: r.code },
        });
        return r;
      };
      if (tenantOf(tx).userId !== turn.userId || !(await agentAllowed(tx, turn.userId, turn.agentId)))
        return refuse(refused("not_allowed"), null);
      const found = await open(tx, turn.userId, change.workSessionId);
      if (!found) return refuse(refused("not_found"), null);
      const { s } = found;
      if (!(await allowed(tx, turn.userId, found, change))) return refuse(refused("not_allowed"), s);
      const at = await bind(tx, turn.userId, found, change, tainted);
      if (!at.ok) return refuse(at, s);
      const stored: Stored = { change, bound: at.bound };

      // A stop undoes nothing and the owner just asked for it: their own session's turn stops now.
      if (change.action === "interrupt" && !tainted && s.createdBy === turn.userId) {
        const failed = await withSavepoint(
          tx,
          async (sp) => {
            await perform(sp, {
              operationId: turn.eventId,
              userId: turn.userId,
              agentId: turn.agentId,
              tainted,
              stored,
            });
            return null;
          },
          () => true,
        ).catch(codeOf);
        if (failed) return refuse(refused(failed), s);
        await audit(tx, turn, s, {
          action: "work_zone.interrupt_requested",
          result: "success",
          metadata: { promptId: at.bound.turn?.promptId },
        });
        return { ok: true, action: "interrupt", status: "requested" };
      }

      const out = await propose(tx, turn, s, stored, tainted);
      if (!("approvalId" in out)) return refuse(out, s);
      await audit(tx, turn, s, {
        action: "work_zone.change_proposed",
        result: "success",
        metadata: {
          change: change.action,
          approvalId: out.approvalId,
          ...(tainted ? { tainted: true } : {}),
        },
      });
      return { ok: true, action: change.action, status: "proposed", approvalId: out.approvalId };
    },
  };
}
