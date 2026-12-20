import {
  SESSION_RENAME_DECIDE_WITHIN_MS,
  type SessionSettleFrame,
  type SessionSettleRefusal,
  type SessionSettleResultFrame,
  WorkSession,
} from "@ocw/contracts";
import { type Tx, workPrompts, workSessions } from "@ocw/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict } from "../../lib/errors";
import type { AuditService } from "../audit";
import {
  DeviceAuthorityLost,
  type SendResult,
  sendDeviceReply,
  type VerifiedDeviceSocket,
  withDeviceSocket,
} from "../device";
import type { PermissionService } from "../organization";
import { sessionFactsForUsers } from "./facts";
import type { SessionRow, WorkSessionService } from "./service";
import { ACTIVE_STATES, IN_FLIGHT, UUID_RE } from "./states";

/**
 * Settling a Work Zone session (Phase 07.13.1.1.2, D-01 … D-06, ADR-0049). Settled is ONE session-level state
 * (`work_sessions.settled_at`), the same for every viewer like the title: the session's work is done, so it moves to
 * Settled in everyone's sidebar. It is not Archive: settling never stops a turn, cancels a prompt, touches the device or
 * changes the status, and the session stays fully usable; new work (a queued prompt, a queued prompt that starts:
 * `WorkSessionService.reopen`) brings it back without an audit (D-03).
 *
 * Who decides: a person through `POST /work-sessions/:id/settle` and `/unsettle`, with the rename's grain
 * (`work_session.configure`, on a session that is not archived); the session's agent through `ocw_session` › `settle`,
 * decided here by the API alone over the Device Link, for its own turn and only for an author who may configure the
 * session. `applySettled` is the one writer for both.
 */

const SessionParams = z.object({ id: z.uuid() });

/**
 * D-06: whether `userId` may have the session's agent settle it: the resolver's `work_session.read` and
 * `work_session.configure` on that person's own session facts (`sessionFactsForUsers`, the builder every reader uses),
 * as `stillReading` decides. The grant's `settle` at send time and the agent's call at decision time both ask here; a
 * bot's prompt is decided on the person it speaks for (its author user), as the rename is.
 */
export async function authorMaySettle(
  tx: Tx,
  perms: PermissionService,
  s: Pick<SessionRow, "id" | "createdBy" | "deviceId">,
  userId: string,
): Promise<boolean> {
  const facts = (await sessionFactsForUsers(tx, s, [userId])).get(userId);
  if (!facts) return false;
  // One load of the person's principal facts and the rules, then both decisions in memory (as `usersAllowed` decides).
  const decider = await perms.usersDecider(tx, [userId]);
  return (["work_session.read", "work_session.configure"] as const).every((permission) =>
    decider.allowed([userId], permission, () => facts).includes(userId),
  );
}

export interface ApplySettledDeps {
  audit: AuditService;
  svc: Pick<WorkSessionService, "emitSession" | "session">;
}

export interface ApplySettledAudit {
  by: "user" | "agent";
  userId: string | null;
  agentId?: string | null;
  /** The turn an agent settled the session in (agent settles only). */
  promptId?: string;
  /** `device` when the settle arrived from the session's device (the agent's tool); the actor is then the device. */
  actorKind?: "user" | "device";
}

/**
 * Settles (or, with `settled = false`, reopens) the LOCKED session `s`: one conditional UPDATE of `settled_at` and
 * `updated_at` (a freshly settled session sorts first in Settled; one moved back stays in the active list for the idle
 * window); already in that state = no write, no audit, no emit. Then the `work_session.settled` / `unsettled` audit
 * (`{ by }`, plus the turn for an agent) and the session on `ws:` and to its readers. Answers whether it changed and
 * the session as this transaction reads it.
 */
export async function applySettled(
  tx: Tx,
  deps: ApplySettledDeps,
  s: SessionRow,
  settled: boolean,
  audit: ApplySettledAudit,
): Promise<{ changed: boolean; session: WorkSession | null }> {
  const [row] = await tx
    .update(workSessions)
    .set(
      settled ? { settledAt: sql`now()`, updatedAt: sql`now()` } : { settledAt: null, updatedAt: sql`now()` },
    )
    .where(
      and(
        eq(workSessions.id, s.id),
        settled ? isNull(workSessions.settledAt) : isNotNull(workSessions.settledAt),
      ),
    )
    .returning({ settledAt: workSessions.settledAt });
  if (!row) return { changed: false, session: await deps.svc.session(tx, s.id) };
  s.settledAt = row.settledAt;
  const device = audit.actorKind === "device";
  await deps.audit.record(tx, {
    action: settled ? "work_session.settled" : "work_session.unsettled",
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    userId: audit.userId,
    ...(device ? { actorKind: "device" as const, actorId: s.deviceId } : {}),
    ...(audit.agentId ? { agentId: audit.agentId } : {}),
    metadata: { by: audit.by, ...(audit.promptId ? { promptId: audit.promptId } : {}) },
  });
  return { changed: true, session: await deps.svc.emitSession(tx, s.id) };
}

export interface SettleRouteDeps {
  svc: WorkSessionService;
  /** The route family's lock + audience 404 + grain assertion (routes.ts `lockedFor`). */
  lockedFor(
    req: FastifyRequest,
    tx: Tx,
    id: string,
    permission: "work_session.configure",
  ): Promise<SessionRow>;
}

/**
 * D-04: `POST /work-sessions/:id/settle` and `/unsettle`, the rename's grain, 409 `session_archived` on an archived
 * session and 409 `session_ended` on a failed or completed one (review WR-02).
 */
export function registerSettleRoutes(app: App, core: Core, deps: SettleRouteDeps): void {
  const { svc, lockedFor } = deps;
  const tags = ["work-session"];
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  const route = (
    path: "settle" | "unsettle",
    settled: boolean,
    archivedMessage: string,
    endedMessage: string,
  ) =>
    app.post(
      `/work-sessions/:id/${path}`,
      { ...user, schema: { tags, params: SessionParams, response: { 200: WorkSession } } },
      async (req) =>
        core.db.withTenant(tenant(req), async (tx) => {
          const s = await lockedFor(req, tx, req.params.id, "work_session.configure");
          if (s.status === "archived") throw conflict(archivedMessage, "session_archived");
          // Review WR-02: a failed or completed session sits in Settled whatever `settled_at` says; settling it or
          // moving it back would change nothing anyone sees (a prompt that restarts it reopens it, D-03).
          if (s.status === "failed" || s.status === "completed")
            throw conflict(endedMessage, "session_ended");
          const { session } = await applySettled(tx, { audit: core.audit, svc }, s, settled, {
            by: "user",
            userId: authOf(req).userId,
          });
          return session!;
        }),
    );
  route("settle", true, "Archived sessions can't be settled", "Ended sessions can't be settled");
  route(
    "unsettle",
    false,
    "Archived sessions can't be moved back to active",
    "Ended sessions can't be moved back to active",
  );
}

/** What the agent settle decision answers: settled (already settled included), or one refusal. */
type SettleDecision = SessionSettleResultFrame["result"];

/**
 * D-06, D-08: the device's `session.settle` frames, the agent of a session calling `ocw_session` › `settle`. Decided in
 * the tenant of the device the link authenticated (never an organization the frame names), under the session's lock,
 * in this order: the session is this device's (else `not_available`, the same answer as another organization's id,
 * which RLS hides), it is active (an archived session never is) and the named prompt of this session is in flight
 * (else `no_turn`), its author still reads the session and may configure it (`authorMaySettle`, else
 * `not_available`), and the device is still waiting: nothing is written once `SESSION_RENAME_DECIDE_WITHIN_MS` passed
 * since the link received the frame (`not_available`). Then `applySettled` with the device as actor; a session already
 * settled is a success with no write.
 *
 * The answer goes through `reply`, on the requesting socket only, after the transaction. A refusal writes nothing; an
 * error answers `not_available` and is logged by its name with the device and session ids only.
 */
export function createSessionSettleHandler(
  core: Core,
  svc: WorkSessionService,
  perms: PermissionService,
): {
  onSessionSettle(
    device: VerifiedDeviceSocket,
    frame: SessionSettleFrame,
    reply: (frame: SessionSettleResultFrame) => SendResult,
    receivedAt?: number,
  ): Promise<void>;
} {
  return {
    async onSessionSettle(device, frame, reply, receivedAt = Date.now()) {
      let result: SettleDecision;
      try {
        result = await withDeviceSocket(core, device, null, (tx) =>
          decideAgentSettle(tx, core, svc, perms, device, frame, receivedAt),
        );
      } catch (err) {
        if (err instanceof DeviceAuthorityLost) throw err;
        core.log.warn(
          { deviceId: device.deviceId, sessionId: frame.sessionId, error: (err as Error | undefined)?.name },
          "work session agent settle failed",
        );
        result = { ok: false, reason: "not_available" };
      }
      try {
        await sendDeviceReply(core, device, () =>
          reply({ type: "session.settle.result", requestId: frame.requestId, result }),
        );
      } catch (err) {
        if (err instanceof DeviceAuthorityLost) throw err;
        core.log.warn(
          { deviceId: device.deviceId, sessionId: frame.sessionId, error: (err as Error | undefined)?.name },
          "work session agent settle reply failed",
        );
      }
    },
  };
}

async function decideAgentSettle(
  tx: Tx,
  core: Core,
  svc: WorkSessionService,
  perms: PermissionService,
  device: VerifiedDeviceSocket,
  frame: SessionSettleFrame,
  receivedAt: number,
): Promise<SettleDecision> {
  const refuse = (reason: SessionSettleRefusal): SettleDecision => ({ ok: false, reason });
  const s = await svc.lock(tx, frame.sessionId);
  if (!s || s.folderPreparationId || s.deviceId !== device.deviceId) return refuse("not_available");
  if (!ACTIVE_STATES.includes(s.status) || !UUID_RE.test(frame.promptId)) return refuse("no_turn");
  const [prompt] = await tx
    .select({
      status: workPrompts.status,
      authorUserId: workPrompts.authorUserId,
      authorAgentId: workPrompts.authorAgentId,
    })
    .from(workPrompts)
    .where(and(eq(workPrompts.id, frame.promptId), eq(workPrompts.workSessionId, s.id)));
  if (!prompt || !IN_FLIGHT.includes(prompt.status)) return refuse("no_turn");
  // A turn keeps running after its author lost the session or its configure grain (no cut turn), but it no longer
  // speaks for them: decided again now, not only when the grant was sent (T-07.13.1.1.2-02-03).
  if (!(await authorMaySettle(tx, perms, s, prompt.authorUserId))) return refuse("not_available");
  // The device has stopped waiting (or is about to); a settle now would be one the agent was told failed.
  if (Date.now() - receivedAt > SESSION_RENAME_DECIDE_WITHIN_MS) return refuse("not_available");
  await applySettled(tx, { audit: core.audit, svc }, s, true, {
    by: "agent",
    userId: prompt.authorUserId,
    agentId: prompt.authorAgentId,
    promptId: frame.promptId,
    actorKind: "device",
  });
  return { ok: true };
}
