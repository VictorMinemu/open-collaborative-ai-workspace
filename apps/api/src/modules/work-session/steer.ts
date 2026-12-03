import { STEER_REFUSAL_TEXT, type SteerRefusal, steerSupported, WorkPrompt } from "@ocw/contracts";
import { devices, type Tx, workPrompts } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { attachmentRowsForWorkPrompt } from "../artifact";
import type { AuditService } from "../audit";
import type { DeviceHub } from "../device";
import type { SessionRow, WorkSessionService } from "./service";
import { IN_FLIGHT } from "./states";

/**
 * Steering a queued Work Zone prompt into the running turn (Phase 07.13.1.1.4, D-01 … D-03, ADR-0051). A person moves
 * one queued prompt into the turn the session's device is running now, instead of waiting for it to end: the prompt
 * goes out at once as a `prompt` command with `delivery: "steer"`, and the device joins it to that turn (confirmed by
 * `prompt.steered`, stored only by `WorkSessionService.joinSteer`) or runs it as the next turn when it cannot.
 *
 * Who decides: `work_session.prompt` on the session, the queue's own rule (whoever may prompt the session may edit,
 * reorder, remove or steer its queued prompts), under the session lock. The prompt itself is decided as its own turn
 * would be (`WorkSessionService.authorTurn`: its author's live access and cap, a bot's layer and taint), so a steer never
 * runs above what the arbiter would have let it run at. A refusal answers 409 with one fixed sentence and writes
 * nothing: the prompt stays queued and is decided again at its own turn exactly as before.
 */

const PromptParams = z.object({ id: z.uuid(), pid: z.uuid() });

export interface SteerRouteDeps {
  svc: WorkSessionService;
  hub: Pick<DeviceHub, "enqueue">;
  lockedFor(req: FastifyRequest, tx: Tx, id: string, permission: "work_session.prompt"): Promise<SessionRow>;
}

/** D-01: `POST /work-sessions/:id/prompts/:pid/steer` → 200 with the steered prompt; 409 `SteerRefusal` otherwise. */
export function registerSteerRoutes(app: App, core: Core, deps: SteerRouteDeps): void {
  const { svc, hub, lockedFor } = deps;
  const tags = ["work-session"];
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  app.post(
    "/work-sessions/:id/prompts/:pid/steer",
    { ...user, schema: { tags, params: PromptParams, response: { 200: WorkPrompt } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const s = await lockedFor(req, tx, req.params.id, "work_session.prompt");
        return steerQueuedPrompt(tx, { svc, hub, audit: core.audit }, s, req.params.pid, authOf(req).userId);
      }),
  );
}

export interface SteerDeps {
  svc: Pick<
    WorkSessionService,
    "authorTurn" | "ensureAccount" | "reopen" | "emitPrompt" | "emitSession" | "prompts"
  >;
  hub: Pick<DeviceHub, "enqueue">;
  audit: AuditService;
}

const refuse = (code: SteerRefusal) => conflict(STEER_REFUSAL_TEXT[code], code);

/**
 * Steers queued prompt `promptId` of the LOCKED session `s` into the turn it runs, as `actorUserId`. Checks, cheapest
 * and most stable first, one refusal per call: a prompt of another session (404), `prompt_not_queued`, `bot_prompt`,
 * `has_files`, `not_running`, `steer_unsupported`, `author_not_allowed`, `account_unavailable`. Then the prompt is
 * `dispatched` into the joined prompt (the oldest in-flight prompt not itself steered: a turn handed to the device but
 * not started yet counts), one `prompt` command with `delivery: "steer"` and no files, images or account (the turn's
 * own account serves it), one `work_prompt.steered` audit (ids and the mode flags, never the text), and the prompt and
 * session on `ws:`.
 */
export async function steerQueuedPrompt(
  tx: Tx,
  deps: SteerDeps,
  s: SessionRow,
  promptId: string,
  actorUserId: string,
): Promise<WorkPrompt> {
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, s.id)));
  if (!p) throw notFound("Prompt not found");
  if (p.status !== "queued") throw refuse("prompt_not_queued");
  // D-01: a bot's prompt waits for its own turn in this phase (bots steering their sessions is deferred). A prompt a
  // person started from a bot's proposal is that person's.
  if (p.authorAgentId !== null) throw refuse("bot_prompt");
  // D-08: files (images included) go with a turn of their own; a steer carries text only.
  if ((await attachmentRowsForWorkPrompt(tx, p.id)).length > 0) throw refuse("has_files");
  const [into] =
    s.status === "running" || s.status === "waiting_approval"
      ? await tx
          .select({ id: workPrompts.id })
          .from(workPrompts)
          .where(
            and(
              eq(workPrompts.workSessionId, s.id),
              inArray(workPrompts.status, IN_FLIGHT),
              isNull(workPrompts.steeredInto),
            ),
          )
          .orderBy(asc(workPrompts.dispatchedAt), asc(workPrompts.position))
          .limit(1)
      : [];
  if (!into) throw refuse("not_running");
  // D-02: an older daemon never gets a steer; the capability is the one its stored runtime entry announces.
  const [device] = await tx
    .select({ runtimeInfo: devices.runtimeInfo })
    .from(devices)
    .where(eq(devices.id, s.deviceId));
  if (!steerSupported(device?.runtimeInfo, s.runtime)) throw refuse("steer_unsupported");
  // The arbiter's own per-author decision, with no write: the prompt is decided again at its own turn.
  const decided = await deps.svc.authorTurn(tx, s, p);
  if (!decided.ok) throw refuse("author_not_allowed");
  // Review WR-06: the arbiter's account check too. A steer rides the turn's own account, so the session must still be
  // able to serve on it: one the arbiter would replace (removed, disabled, needing a sign-in, cooling) or could not
  // serve at all is refused, and the refusal rolls back whatever the check wrote (the switch happens at the next turn).
  const accountBefore = s.poolAccountId;
  const account = await deps.svc.ensureAccount(tx, s);
  if (!account.ok || s.poolAccountId !== accountBefore) throw refuse("account_unavailable");
  const mode = decided.mode;
  const [steered] = await tx
    .update(workPrompts)
    .set({ status: "dispatched", dispatchedAt: sql`now()`, permissionMode: mode, steeredInto: into.id })
    .where(and(eq(workPrompts.id, p.id), eq(workPrompts.status, "queued")))
    .returning();
  if (!steered) throw refuse("prompt_not_queued");
  // ADR-0049 § 4: a prompt's first dispatch reopens a settled session, a steer included.
  if (p.permissionMode === null) await deps.svc.reopen(tx, s);
  await deps.hub.enqueue(tx, {
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "prompt",
    payload: { promptId: p.id, text: p.body, permissionMode: mode, delivery: "steer" },
  });
  await deps.audit.record(tx, {
    action: "work_prompt.steered",
    resourceType: "work_prompt",
    resourceId: p.id,
    userId: actorUserId,
    deviceId: s.deviceId,
    sessionId: s.id,
    // Review IN-08: the mode flags `work_prompt.dispatched` carries (D-04).
    metadata: {
      promptId: p.id,
      intoPromptId: into.id,
      authorId: p.authorUserId,
      requestedMode: s.permissionMode,
      effectiveMode: mode,
      capped: mode !== s.permissionMode,
      ...(mode === "fullAccess" ? { fullAccess: true } : {}),
    },
  });
  await deps.svc.emitPrompt(tx, steered);
  await deps.svc.emitSession(tx, s.id);
  const dto = (await deps.svc.prompts(tx, s.id)).find((w) => w.id === p.id);
  if (!dto) throw notFound("Prompt not found");
  return dto;
}
