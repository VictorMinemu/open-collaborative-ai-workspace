import {
  Id,
  IdParams,
  OpenWorkTerminalRequest,
  RenameWorkTerminalRequest,
  RestartWorkTerminalRequest,
  type TerminalOp,
  WORK_TERMINAL_AUDIT,
  WORK_TERMINAL_LIMITS,
  WORK_TERMINAL_REFUSAL_TEXT,
  WorkTerminal,
  WorkTerminalList,
  type WorkTerminalRefusal,
} from "@ocw/contracts";
import { projects, type Tx, workSessions, workTerminals } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { sessionFacts } from "../work-session";
import { ownDevices, terminalRefusal } from "./access";
import {
  announce,
  endTerminal,
  ownTerminal,
  ownTerminals,
  prune,
  type TerminalRow,
  toTerminal,
} from "./store";

/**
 * `/api/v1/work-terminals` (ADR-0203): the person's own terminals. Whoever does not own the computer gets the answer for
 * something that does not exist, and a record says it was tried.
 */

const tags = ["work-zone"];
const NOT_FOUND = "Terminal not found";
const PROJECT_NOT_FOUND = "Project not found";
/** A transaction's outcome: a refusal is recorded before it is thrown, and a throw would roll its record back. */
type Refused = { refused: HttpError; reason: string; deviceId: string | null; projectId: string | null };

export interface TerminalRoutesDeps {
  core: Core;
  perms: PermissionService;
  send(deviceId: string, op: TerminalOp): Promise<void>;
  /** After commit: every instance's sockets of these terminals read them again. */
  changed(terminalIds: readonly string[], owner: { organizationId: string; userId: string }): Promise<void>;
}

const refusedBy = (reason: WorkTerminalRefusal) =>
  new HttpError(
    reason === "denied" || reason === "off_policy" ? 403 : 409,
    `terminal_${reason}`,
    WORK_TERMINAL_REFUSAL_TEXT[reason],
  );

export function registerTerminalRoutes(app: App, deps: TerminalRoutesDeps): void {
  const { core, perms, send, changed } = deps;
  const guarded = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const openLimit = app.rateLimit({
    max: WORK_TERMINAL_LIMITS.opensPerMinute,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `terminal:${req.auth?.userId ?? req.ip}`,
  });

  /** Runs `work`; a refusal is committed to the audit log, then thrown. */
  async function decided<T extends object>(
    req: FastifyRequest,
    work: (tx: Tx, userId: string) => Promise<T | Refused>,
  ): Promise<T> {
    const result = await core.db.withTenant(tenant(req), async (tx) => {
      const { userId } = authOf(req);
      markDecided(req);
      const out = await work(tx, userId);
      if ("refused" in out)
        await core.audit.record(tx, {
          action: WORK_TERMINAL_AUDIT.refused,
          result: "denied",
          resourceType: "work_terminal",
          resourceId: null,
          deviceId: out.deviceId,
          metadata: { reason: out.reason, ...(out.projectId ? { projectId: out.projectId } : {}) },
        });
      return out;
    });
    if ("refused" in result) throw result.refused;
    return result;
  }

  /** The person's own terminal, still allowed on its computer; else a refusal. */
  async function usable(tx: Tx, userId: string, id: string): Promise<{ row: TerminalRow } | Refused> {
    const row = await ownTerminal(tx, userId, id);
    if (!row) throw notFound(NOT_FOUND);
    const [device] = await ownDevices(tx, userId, row.deviceId);
    const reason = device ? await terminalRefusal(tx, perms, userId, device) : "denied";
    return reason
      ? { refused: refusedBy(reason), reason, deviceId: row.deviceId, projectId: row.projectId }
      : { row };
  }

  const owner = (req: FastifyRequest) => {
    const { organizationId, userId } = authOf(req);
    return { organizationId, userId };
  };

  app.get(
    "/work-terminals",
    { ...guarded, schema: { tags, response: { 200: WorkTerminalList } } },
    async (req) => {
      const { list, ended } = await core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        markDecided(req);
        const ended = await prune(core, tx, userId);
        const devices: WorkTerminalList["devices"] = [];
        for (const d of await ownDevices(tx, userId)) {
          const refusal = await terminalRefusal(tx, perms, userId, d);
          // Off for the whole organization: nothing to offer or explain anywhere.
          if (refusal === "off_policy") return { list: { terminals: [], devices: [] }, ended };
          devices.push({ deviceId: d.id, refusal });
        }
        return { list: { terminals: (await ownTerminals(tx, userId)).map(toTerminal), devices }, ended };
      });
      if (ended.length) await changed(ended, owner(req));
      return list;
    },
  );

  app.post(
    "/work-terminals",
    {
      ...guarded,
      preHandler: openLimit,
      schema: { tags, body: OpenWorkTerminalRequest, response: { 201: WorkTerminal } },
    },
    async (req, reply) => {
      const { projectId, sessionId, name, cols, rows } = req.body;
      const { row, localId, ended } = await decided(req, async (tx, userId) => {
        const [project] = await tx
          .select({
            id: projects.id,
            deviceId: projects.deviceId,
            localId: projects.localId,
            name: projects.name,
          })
          .from(projects)
          .where(and(eq(projects.id, projectId), isNull(projects.removedAt), isNull(projects.forgottenAt)))
          .limit(1);
        if (!project) throw notFound(PROJECT_NOT_FOUND);
        const refused = (reason: string, error: HttpError): Refused => ({
          refused: error,
          reason,
          deviceId: project.deviceId,
          projectId,
        });
        // One opening at a time per person, so the limits hold.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:work-terminal:${userId}`}))`);
        const [device] = await ownDevices(tx, userId, project.deviceId);
        if (!device) return refused("not_owner", notFound(PROJECT_NOT_FOUND));
        const reason = await terminalRefusal(tx, perms, userId, device);
        if (reason) return refused(reason, refusedBy(reason));
        if (sessionId) {
          const [session] = await tx
            .select({
              id: workSessions.id,
              createdBy: workSessions.createdBy,
              deviceId: workSessions.deviceId,
            })
            .from(workSessions)
            .where(
              and(
                eq(workSessions.id, sessionId),
                eq(workSessions.projectId, projectId),
                eq(workSessions.deviceId, project.deviceId),
              ),
            )
            .limit(1);
          const user = { kind: "user" as const, userId };
          if (
            !session ||
            !(await perms.decide(tx, user, "work_session.read", await sessionFacts(tx, userId, session)))
              .allowed
          )
            return refused("session_not_found", notFound("Session not found"));
        }
        const ended = await prune(core, tx, userId);
        const open = await ownTerminals(tx, userId);
        if (
          open.length >= WORK_TERMINAL_LIMITS.perPerson ||
          open.filter((t) => t.deviceId === device.id).length >= WORK_TERMINAL_LIMITS.perDevice
        )
          return refused("limit", refusedBy("limit"));
        const taken = new Set(open.filter((t) => t.projectId === projectId).map((t) => t.name));
        let given = name ?? "Terminal";
        for (let n = 2; !name && taken.has(given); n++) given = `Terminal ${n}`;
        const [row] = await tx
          .insert(workTerminals)
          .values({
            organizationId: authOf(req).organizationId,
            userId,
            deviceId: device.id,
            projectId,
            workSessionId: sessionId ?? null,
            name: given,
          })
          .returning();
        await core.audit.record(tx, {
          action: WORK_TERMINAL_AUDIT.opened,
          resourceType: "work_terminal",
          resourceId: row!.id,
          deviceId: device.id,
          clientKind: authOf(req).clientKind,
          metadata: { projectId, ...(sessionId ? { workSessionId: sessionId } : {}) },
        });
        await announce(core, tx, userId, row!.id);
        return { row: row!, localId: project.localId, ended };
      });
      await send(row.deviceId, {
        op: "open",
        terminalId: row.id,
        projectLocalId: localId,
        sessionId: row.workSessionId,
        cols,
        rows,
      });
      if (ended.length) await changed(ended, owner(req));
      return reply.code(201).send(toTerminal(row));
    },
  );

  app.patch(
    "/work-terminals/:id",
    {
      ...guarded,
      schema: { tags, params: IdParams, body: RenameWorkTerminalRequest, response: { 200: WorkTerminal } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        markDecided(req);
        const row = await ownTerminal(tx, userId, req.params.id);
        if (!row) throw notFound(NOT_FOUND);
        const [saved] = await tx
          .update(workTerminals)
          .set({ name: req.body.name })
          .where(eq(workTerminals.id, row.id))
          .returning();
        await announce(core, tx, userId, row.id);
        return toTerminal(saved!);
      }),
  );

  app.post(
    "/work-terminals/:id/restart",
    {
      ...guarded,
      preHandler: openLimit,
      schema: { tags, params: IdParams, body: RestartWorkTerminalRequest, response: { 200: WorkTerminal } },
    },
    async (req) => {
      const { row } = await decided(req, async (tx, userId) => {
        const found = await usable(tx, userId, req.params.id);
        if ("refused" in found) return found;
        if (found.row.state !== "exited")
          throw new HttpError(409, "terminal_running", "This terminal is still running.");
        const [row] = await tx
          .update(workTerminals)
          .set({ state: "starting", exitCode: null, busy: false, startedAt: sql`now()` })
          .where(eq(workTerminals.id, found.row.id))
          .returning();
        await core.audit.record(tx, {
          action: WORK_TERMINAL_AUDIT.opened,
          resourceType: "work_terminal",
          resourceId: found.row.id,
          deviceId: found.row.deviceId,
          clientKind: authOf(req).clientKind,
          metadata: { projectId: found.row.projectId, restart: true },
        });
        await announce(core, tx, userId, found.row.id);
        return { row: row! };
      });
      await send(row.deviceId, { op: "restart", terminalId: row.id, ...req.body });
      await changed([row.id], owner(req));
      return toTerminal(row);
    },
  );

  // Closing needs no switch and no online computer: ending is always allowed. A computer that missed it hears it when it
  // comes back, because the row is gone.
  app.delete(
    "/work-terminals/:id",
    { ...guarded, schema: { tags, params: IdParams } },
    async (req, reply) => {
      const row = await core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        markDecided(req);
        const row = await ownTerminal(tx, userId, Id.parse(req.params.id));
        if (!row) throw notFound(NOT_FOUND);
        await endTerminal(core, tx, row, "closed", "user");
        return row;
      });
      await send(row.deviceId, { op: "close", terminalId: row.id });
      await changed([row.id], owner(req));
      return reply.code(204).send();
    },
  );
}
