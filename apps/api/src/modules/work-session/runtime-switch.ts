import {
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  compatibilityOf,
  EffortLevel,
  EventTypes,
  Id,
  minMode,
  PendingRuntime,
  PermissionMode,
  POOL_PROVIDER_OF_RUNTIME,
  type RuntimeChoice,
  RuntimeId,
  RuntimeInfo,
  type SessionEvent,
  type SessionSettingsPatch,
  type SwitchSessionRuntimeRequest,
  UPDATE_FOR_POOL_TEXT,
  type WorkSession,
} from "@ocw/contracts";
import { devices, projects, type Tx, withSavepoint, workSessionAllowances, workSessions } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthContext } from "../../core";
import { conflict } from "../../lib/errors";
import { noAccountSentence, type PoolAccountRow, previewAccountSources } from "../account-pool";
import { AuthzDeniedError } from "../organization";
import { withSessionCreator } from "../skills";
import { sessionAdmission } from "./admission";
import { confirmRetirement, requestRetirement } from "./approval-expiry";
import { loadControlsContext } from "./context";
import { buildRuntimeControls, decideSettings, highestAvailableMode, storedSettings } from "./controls";
import { sessionFacts } from "./facts";
import { awaitingHandoff } from "./launch-context";
import type { SessionRow, WorkSessionDeps, WorkSessionService } from "./service";
import { RUNTIME_LABEL, settingsDenied } from "./settings-denied";

/**
 * ADR-0158: one session continues on another agent. The session, its queue, its people and its history stay; only the
 * process on the device and that agent's own thread are new. A person's choice waits in `work_sessions.pending_runtime`
 * and is applied between turns, never inside one:
 *
 * - an idle session retires its process through the fence of `approval-expiry.ts` (late events of the old agent are
 *   dropped, nothing starts until the device proves the teardown) and `WorkSessionService.restart` starts the new one;
 * - a session with no process (failed, completed, or gone after a restart) just starts on the new agent.
 *
 * Everything a start decides is decided twice, when the person asks and when the change is applied: the organization's
 * policy, the device's opt-in and catalog, the person's cap, the host owner's consent for this agent (ADR-0085) and the
 * account. The permission mode is never raised, and an "allow for this session" does not follow.
 */

const Waiting = PendingRuntime.extend({
  effort: EffortLevel.nullable(),
  by: Id,
  at: z.string(),
});
type Waiting = z.infer<typeof Waiting>;
type Target = Pick<Waiting, "runtime" | "model" | "effort">;

/** The change waiting on a session, or null (an unreadable value counts as none). */
export function waitingRuntime(s: Pick<SessionRow, "pendingRuntime">): Waiting | null {
  return Waiting.safeParse(s.pendingRuntime).data ?? null;
}

const refuse = (message: string, code = "runtime_switch_unavailable") => conflict(message, code);

/** Why this session cannot move at all, whoever asks. */
async function sessionBlock(tx: Tx, s: SessionRow): Promise<string | null> {
  if (s.status === "archived") return "This session is archived.";
  if (s.startedByAgentId) return "A bot runs this session with the agent of its Work Zone profile.";
  if (s.readOnly) return "This session only looked at the project.";
  if (s.folderPreparationId) return "This private folder session keeps the agent you reviewed.";
  if (s.checkoutConflict) return "Choose what to do with the project first.";
  const [project] = await tx
    .select({ kind: projects.kind })
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (project?.kind === "scratch") return "Save this temporary folder as a project to change its agent.";
  if (s.taintedAt && (await awaitingHandoff(tx, s.id))) return "Send the reviewed message first.";
  return null;
}

interface Host {
  name: string;
  generation: number;
  poolVersion: number | null;
  modelProxy: boolean;
  runtimes: RuntimeInfo[];
}
export async function hostOf(tx: Tx, deviceId: string): Promise<Host | null> {
  const [d] = await tx
    .select({
      name: devices.name,
      generation: devices.keyGeneration,
      poolVersion: devices.accountPoolVersion,
      modelProxy: devices.modelProxyVersion,
      info: devices.runtimeInfo,
    })
    .from(devices)
    .where(and(eq(devices.id, deviceId), isNull(devices.revokedAt)));
  return d
    ? {
        name: d.name,
        generation: d.generation,
        poolVersion: d.poolVersion,
        modelProxy: d.modelProxy !== null,
        runtimes: z.array(RuntimeInfo).catch([]).parse(d.info),
      }
    : null;
}

/** Why the session's computer cannot run `runtime` now: the same checks as a start, in the same words. */
export async function hostBlock(
  tx: Tx,
  deps: Pick<WorkSessionDeps, "hub" | "pool">,
  s: SessionRow,
  host: Host | null,
  runtime: RuntimeId,
): Promise<string | null> {
  if (!host) return "This computer was removed.";
  // An unbound (v0.6.8 token) device cannot prove that the old agent stopped.
  if (!host.generation) return `Update the Tandem app on ${host.name} to change the agent of a session.`;
  const label = RUNTIME_LABEL[runtime];
  const info = host.runtimes.find((r) => r.id === runtime);
  if (!info?.installed) return `${label} is not installed on ${host.name}.`;
  if (info.unavailable) return CODEX_SANDBOX_UNAVAILABLE_MESSAGE;
  if (compatibilityOf(deps.hub.runtimeManifest, runtime, info.version) === "broken")
    return `${label} ${info.version} on ${host.name} can't run Work Zone sessions. Ask the device owner to update it.`;
  const signedOut = `${label} is not signed in on ${host.name}. Sign in from a terminal first.`;
  if (!deps.pool || host.poolVersion === null) return info.loggedIn ? null : signedOut;
  const source = (await previewAccountSources(tx, { deviceId: s.deviceId, now: new Date() }))?.[runtime];
  if (!source || source.source === "update_needed") return UPDATE_FOR_POOL_TEXT;
  if (source.source === "none") return noAccountSentence(source.resetsAt ? new Date(source.resetsAt) : null);
  return source.source === "device_login" && !info.loggedIn ? signedOut : null;
}

type Decision =
  | {
      ok: true;
      next: SessionSettingsPatch & { permissionMode: PermissionMode };
      account: PoolAccountRow | null;
    }
  | { ok: false; error: Error };

/**
 * Whether `userId` may continue the LOCKED session on `target` now, and with what. Without `apply` nothing is written.
 * With it an allowed decision keeps its two writes (the host consent and the session's runtime); `applySwitch` writes
 * the rest in the same transaction.
 */
async function decide(
  tx: Tx,
  deps: WorkSessionDeps,
  s: SessionRow,
  target: Target,
  userId: string,
  apply: boolean,
): Promise<Decision> {
  const { runtime, model, effort } = target;
  const host = await hostOf(tx, s.deviceId);
  const block = (await sessionBlock(tx, s)) ?? (await hostBlock(tx, deps, s, host, runtime));
  if (block || !host) return { ok: false, error: refuse(block ?? "This computer was removed.") };
  const loaded = await loadControlsContext(tx, deps.perms, {
    deviceId: s.deviceId,
    runtime,
    userId,
    inSession: true,
    projectId: s.projectId,
  });
  if (!loaded) return { ok: false, error: refuse("This computer was removed.") };
  const { ctx } = loaded;
  const denied = (field: string, reason: Parameters<typeof settingsDenied>[1]) => ({
    ok: false as const,
    error: settingsDenied(field, reason),
  });
  const controls = buildRuntimeControls(runtime, ctx, model);
  const runs = controls.models.find((m) => (model ? m.id === model : m.isDefault));
  if (runs && !runs.available) return denied("model", runs.reason ?? "runtime");
  const mode = highestAvailableMode(ctx, model, s.permissionMode);
  if (!mode) {
    const own = controls.permissionModes.find((m) => m.value === s.permissionMode);
    return denied("permissionMode", own?.reason ?? "runtime");
  }
  const base = { model: null, effort: null, contextWindow: null, fastMode: false, permissionMode: mode };
  const settings = decideSettings(base, { model, effort }, runtime, ctx);
  if (!settings.ok) return denied(settings.field, settings.reason);

  let account: PoolAccountRow | null = null;
  if (apply && deps.pool && host.poolVersion !== null) {
    const picked = await deps.pool.select(tx, {
      provider: POOL_PROVIDER_OF_RUNTIME[runtime],
      deviceId: s.deviceId,
      consumer: "work_zone",
      modelProxy: host.modelProxy,
      now: new Date(),
    });
    // `hostBlock` just found an account or an allowed login of the computer's own.
    account = "row" in picked ? picked.row : null;
  }
  const consent = await withSessionCreator(tx, userId, () =>
    withSavepoint(
      tx,
      async (sp) => {
        const admit = async (agreed: PermissionMode | null) => {
          const { rows } = await sp.execute<{ allowed: boolean; ceiling: string | null }>(
            sql`select * from app.switch_work_admission(${s.id}::uuid, ${runtime}, ${agreed})`,
          );
          return rows[0]?.allowed ? rows[0] : null;
        };
        const offered = await admit(null);
        if (!offered) return null;
        const ceiling = PermissionMode.safeParse(offered.ceiling).data;
        const agreed = ceiling ? highestAvailableMode(ctx, model, minMode(mode, ceiling)) : mode;
        // The admission takes the mode of the new start, which delivery compares with it.
        if (!agreed || !(await admit(agreed))) return null;
        await sp.update(workSessions).set({ runtime }).where(eq(workSessions.id, s.id));
        const moved = { ...s, runtime, permissionMode: agreed };
        return (await sessionAdmission(sp, deps.perms, moved, userId, agreed)) === "allowed" ? agreed : null;
      },
      (agreed) => apply && agreed !== null,
    ),
  );
  if (!consent)
    return {
      ok: false,
      error: refuse(
        `The owner of ${host.name} has not allowed ${RUNTIME_LABEL[runtime]} for your sessions in this project.`,
        "host_admission_required",
      ),
    };
  return { ok: true, next: { ...settings.next, permissionMode: consent }, account };
}

/** `SessionControls.switchTo`: the other agents of the session's computer, as `userId` may choose them. */
export async function switchChoices(
  tx: Tx,
  deps: WorkSessionDeps,
  sessionId: string,
  userId: string,
): Promise<RuntimeChoice[]> {
  const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
  if (!s) return [];
  const host = await hostOf(tx, s.deviceId);
  const session = await sessionBlock(tx, s);
  const out: RuntimeChoice[] = [];
  for (const runtime of RuntimeId.options) {
    if (runtime === s.runtime) continue;
    const loaded = await loadControlsContext(tx, deps.perms, {
      deviceId: s.deviceId,
      runtime,
      userId,
      inSession: true,
      projectId: s.projectId,
    });
    // An agent the computer never described has nothing to choose.
    if (!loaded?.ctx.catalog) continue;
    const message = session ?? (await hostBlock(tx, deps, s, host, runtime));
    out.push({
      runtime,
      available: message === null,
      message,
      models: buildRuntimeControls(runtime, loaded.ctx).models,
    });
  }
  return out;
}

async function setWaiting(tx: Tx, s: SessionRow, waiting: Waiting | null) {
  s.pendingRuntime = waiting;
  await tx
    .update(workSessions)
    .set({ pendingRuntime: waiting, updatedAt: sql`now()` })
    .where(eq(workSessions.id, s.id));
}

/** Forget a waiting change (the person chose the current agent again). False when none waited. */
export async function cancelSwitch(tx: Tx, deps: WorkSessionDeps, s: SessionRow): Promise<boolean> {
  const waiting = waitingRuntime(s);
  if (!waiting) return false;
  await setWaiting(tx, s, null);
  await deps.audit.record(tx, {
    action: "work_session.runtime_switch_cancelled",
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    metadata: { from: s.runtime, to: waiting.runtime },
  });
  return true;
}

/**
 * `PUT /work-sessions/:id/runtime` to another agent, with the session LOCKED and `work_session.configure` asserted:
 * the change is decided, recorded and applied at once when nothing runs.
 */
export async function requestSwitch(
  tx: Tx,
  deps: WorkSessionDeps,
  svc: WorkSessionService,
  auth: { userId: string; clientKind: AuthContext["clientKind"] | null },
  s: SessionRow,
  input: SwitchSessionRuntimeRequest,
): Promise<WorkSession> {
  const target = { runtime: input.runtime, model: input.model, effort: input.effort ?? null };
  const decision = await decide(tx, deps, s, target, auth.userId, false);
  if (!decision.ok) throw decision.error;
  await setWaiting(tx, s, { ...target, by: auth.userId, at: new Date().toISOString() });
  await deps.audit.record(tx, {
    action: "work_session.runtime_switch_requested",
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    clientKind: auth.clientKind,
    metadata: { from: s.runtime, to: target.runtime, model: target.model },
  });
  // ADR-0210: one that waits for its agent may wait no more with another one.
  await svc.askNow(tx, s);
  await svc.tryDispatch(tx, s);
  return (await svc.emitSession(tx, s.id))!;
}

/**
 * Apply the change waiting on the LOCKED session. `live`: an idle process holds the session on its device and leaves
 * through the retirement fence, which restarts the session once the device proves it; `ended`: no process does, and the
 * caller starts the new one. True when the session moved. A change that is no longer allowed is dropped with its reason
 * in `lastError`, and the session goes on with the agent it has.
 */
export async function applySwitch(
  tx: Tx,
  deps: WorkSessionDeps,
  svc: WorkSessionService,
  s: SessionRow,
  holder: "live" | "ended",
): Promise<boolean> {
  const waiting = waitingRuntime(s);
  if (!waiting) return false;
  const { by } = waiting;
  const from = s.runtime;
  const moved = { from, to: waiting.runtime, model: waiting.model };
  const about = {
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    userId: by,
  } as const;
  const right = await deps.perms.decide(
    tx,
    { kind: "user", userId: by },
    "work_session.configure",
    await sessionFacts(tx, by, s),
  );
  const decision: Decision = right.allowed
    ? await decide(tx, deps, s, waiting, by, true)
    : {
        ok: false,
        error: right.denial
          ? new AuthzDeniedError(right.denial)
          : refuse("You can no longer change this session."),
      };
  await setWaiting(tx, s, null);
  if (!decision.ok) {
    await deps.audit.record(tx, {
      ...about,
      action: "work_session.runtime_switch_refused",
      result: "denied",
      metadata: moved,
    });
    const lastError = `The session stays on ${RUNTIME_LABEL[from]}. ${RUNTIME_LABEL[waiting.runtime]}: ${decision.error.message}`;
    await svc.setStatus(tx, s, s.status, { lastError: lastError.slice(0, 500) });
    return false;
  }
  const { next, account } = decision;
  const mode = { from: s.permissionMode, to: next.permissionMode };
  const host = await hostOf(tx, s.deviceId);
  const [allowance] = await tx
    .select({ generation: workSessionAllowances.deviceGeneration })
    .from(workSessionAllowances)
    .where(and(eq(workSessionAllowances.workSessionId, s.id), isNull(workSessionAllowances.revokedAt)))
    .limit(1);
  if (holder === "live" || allowance) {
    const record = await requestRetirement(tx, deps, s, allowance?.generation || host!.generation, {
      reason: "runtime_switch",
    });
    // Nothing runs, so there is nothing to prove: only the old agent's allowances are withdrawn. The database accepts a
    // confirmation from the system alone, and this one is the system's.
    if (holder === "ended") await asSystem(tx, () => confirmRetirement(tx, deps, s, record, "ended"));
  }
  const change = {
    runtime: waiting.runtime,
    model: next.model ?? null,
    permissionMode: next.permissionMode,
    settings: storedSettings(next),
    settingsPending: false,
    effectiveSettings: null,
    poolAccountId: account?.id ?? null,
    runtimeSessionId: null,
    lastError: null,
  };
  await tx
    .update(workSessions)
    .set({ ...change, updatedAt: sql`now()` })
    .where(eq(workSessions.id, s.id));
  Object.assign(s, change);
  const event: SessionEvent = { type: "runtime.switched", from, to: s.runtime, model: s.model };
  await deps.realtime.appendEvent(tx, `ws:${s.id}`, EventTypes.workSessionEvent, {
    at: new Date().toISOString(),
    event,
  });
  await deps.audit.record(tx, {
    ...about,
    action: "work_session.runtime_switched",
    metadata: { ...moved, permissionMode: s.permissionMode, poolAccountId: s.poolAccountId },
  });
  if (mode.from === "fullAccess" && mode.to !== "fullAccess")
    await deps.audit.record(tx, {
      ...about,
      action: "work_session.full_access_left",
      metadata: { ...mode, source: "runtime_switch" },
    });
  if (holder === "live") await svc.setStatus(tx, s, "provisioning");
  return true;
}

/** Run `fn` with no person in the transaction's row rules, then put the caller back. */
async function asSystem<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const { rows } = await tx.execute<{ uid: string | null }>(
    sql`select current_setting('app.user_id', true) as uid`,
  );
  await tx.execute(sql`select set_config('app.user_id', '', true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${rows[0]?.uid ?? ""}, true)`);
  }
}
