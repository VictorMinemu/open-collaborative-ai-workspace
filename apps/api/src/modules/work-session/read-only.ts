import { randomUUID } from "node:crypto";
import { devices, projects, type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { answerTo } from "./child-sessions";
import { archiveWorkSession, type WorkSessionControllerDeps } from "./controller";
import { isProjectArchived } from "./projects";
import { mayCreate, mayStartIn, mayUse } from "./proposals";
import { createWorkSession, startIfAdmitted, type WorkSessionStartCode } from "./start";
import { audienceTarget } from "./visibility";

/**
 * Sessions that look into a project and answer once (ADR-0173). No terminal, network, connector, skill or write tool:
 * the device holds them to reading, and one that cannot do so gets nothing. Every call runs in the person's own tenant
 * transaction, whose session it is.
 */
export interface ReadOnlySessions {
  /** A project the person may start sessions in, its computer on or off; null when they may not. */
  project(
    tx: Tx,
    projectId: string,
  ): Promise<{ name: string; device: { name: string; online: boolean } } | null>;
  start(
    tx: Tx,
    p: { agentId: string; projectId: string; title: string; prompt: string },
  ): Promise<
    | { ok: true; sessionId: string }
    | { ok: false; code: WorkSessionStartCode | "host_consent_required"; message: string }
  >;
  outcome(
    tx: Tx,
    sessionId: string,
  ): Promise<{ state: "working" | "offline" | "failed" } | { state: "answered"; text: string }>;
  /** Put away once its answer was read, or given up on. */
  close(tx: Tx, sessionId: string): Promise<void>;
}

const NEEDS_OWNER = "The owner of this computer has not allowed you to start sessions there yet.";

export function createReadOnlySessions(deps: WorkSessionControllerDeps): ReadOnlySessions {
  return {
    async project(tx, projectId) {
      const { userId } = tenantOf(tx);
      const { perms } = deps.startDeps;
      if (!userId || !(await mayCreate(tx, perms, userId))) return null;
      const [found] = await tx
        .select({ name: projects.name, d: devices })
        .from(projects)
        .innerJoin(devices, eq(devices.id, projects.deviceId))
        .where(
          and(
            eq(projects.id, projectId),
            eq(projects.kind, "folder"),
            isNull(projects.folderPreparationId),
            isNull(projects.removedAt),
          ),
        );
      if (!found || !(await mayUse(tx, perms, userId, found.d, projectId))) return null;
      if (!(await mayStartIn(tx, perms, userId, projectId))) return null;
      const unit = (await audienceTarget(tx, projectId))?.unit;
      if (unit && (await isProjectArchived(tx, unit.id))) return null;
      return { name: found.name, device: { name: found.d.name, online: found.d.status === "online" } };
    },

    async start(tx, { agentId, projectId, title, prompt }) {
      const { organizationId, userId } = tenantOf(tx);
      if (!userId) throw new Error("a read-only session belongs to a person");
      const [project] = await tx
        .select({ deviceId: projects.deviceId })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!project) return { ok: false, code: "project_not_found", message: "Project not found" };
      const res = await startIfAdmitted(() =>
        createWorkSession(
          tx,
          deps.startDeps,
          { userId, organizationId, clientKind: null },
          {
            projectId,
            deviceId: project.deviceId,
            runtime: "claude-code",
            permissionMode: "plan",
            rememberMode: false,
            title,
            prompt,
            visibility: { kind: "owner" },
            operationId: randomUUID(),
          },
          { readOnly: true, proposedByAgentId: agentId, firstPromptTainted: true },
        ),
      );
      if (res.ok) return { ok: true, sessionId: res.session.id };
      return res.code === "host_consent_required"
        ? { ok: false, code: res.code, message: NEEDS_OWNER }
        : { ok: false, code: res.code, message: res.message };
    },

    async outcome(tx, sessionId) {
      const [found] = await tx
        .select({ session: workSessions.status, prompt: workPrompts.status, promptId: workPrompts.id })
        .from(workSessions)
        .innerJoin(workPrompts, eq(workPrompts.workSessionId, workSessions.id))
        .where(eq(workSessions.id, sessionId))
        .limit(1);
      if (!found) return { state: "failed" };
      if (found.prompt === "completed") {
        const text = await answerTo(tx, sessionId, found.promptId);
        return text ? { state: "answered", text } : { state: "failed" };
      }
      if (["failed", "cancelled"].includes(found.prompt) || ["failed", "archived"].includes(found.session))
        return { state: "failed" };
      return { state: found.session === "host_offline" ? "offline" : "working" };
    },

    async close(tx, sessionId) {
      const s = await deps.svc.lock(tx, sessionId);
      if (s?.readOnly) await archiveWorkSession(tx, deps, s);
    },
  };
}
