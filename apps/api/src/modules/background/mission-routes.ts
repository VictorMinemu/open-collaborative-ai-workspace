import {
  BackgroundListQuery,
  Id,
  MissionCreate,
  MissionDecision,
  MissionEdit,
  MissionList,
  MissionView,
} from "@ocw/contracts";
import { missions, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { backgroundRequest } from "../../lib/background-request";
import { conflict, notFound } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import {
  auditMission,
  proposeMission,
  type ReviewedMission,
  readMission,
  saveMissionTerms,
} from "./mission-plan";
import { listMissions, missionDetail } from "./mission-view";

export type MissionAcceptance = {
  lock(tx: Tx): Promise<void>;
  start(tx: Tx, review: ReviewedMission): Promise<string>;
  deliver(tx: Tx, taskId: string): Promise<void>;
};
const stale = () =>
  conflict("This plan changed. Review the current plan before deciding.", "mission_changed");

async function editMission(tx: Tx, deps: BackgroundDeps, id: string, input: MissionEdit) {
  const request = await backgroundRequest(tx, input.requestId, "mission.edit", { id, ...input });
  if (request.previous) return missionDetail(tx, deps, request.previous);
  const review = await readMission(tx, deps, id, true);
  if (!review) throw notFound();
  const { row, context } = review;
  if (row.status !== "draft" || row.version !== input.expectedVersion) throw stale();
  const [edited] = await tx
    .update(missions)
    .set({ revision: row.revision + 1, version: row.version + 1 })
    .where(eq(missions.id, id))
    .returning();
  if (!edited) throw stale();
  await saveMissionTerms(tx, deps, edited, context, input.plan);
  await request.save(id);
  return missionDetail(tx, deps, id);
}

export async function decideMission(
  tx: Tx,
  deps: BackgroundDeps,
  id: string,
  input: MissionDecision,
  accept?: MissionAcceptance,
) {
  const request = await backgroundRequest(tx, input.requestId, "mission.decide", { id, ...input });
  if (request.previous) return missionDetail(tx, deps, request.previous);
  const accepting = input.action === "accept";
  if (accepting) await accept?.lock(tx);
  const review = await readMission(tx, deps, id, true);
  if (!review) throw notFound();
  const { row, revision, current } = review;
  if (revision.actionHash !== input.actionHash) throw stale();
  if (accepting && row.status === "accepted" && input.expectedVersion === row.revision) {
    await request.save(id);
    return missionDetail(tx, deps, id);
  }
  if (row.status !== "draft" || row.version !== input.expectedVersion || !current) throw stale();
  if (accepting && !accept) throw conflict("Mission scheduling is unavailable.", "unsupported");
  const taskId = accepting && accept ? await accept.start(tx, review) : null;
  const [changed] = await tx
    .update(missions)
    .set({
      status: accepting ? "accepted" : "declined",
      version: row.version + 1,
      decidedAt: new Date().toISOString(),
      taskId,
    })
    .where(eq(missions.id, id))
    .returning();
  if (!changed) throw stale();
  if (taskId && accept) await accept.deliver(tx, taskId);
  await auditMission(tx, deps, changed, accepting ? "accepted" : "declined");
  await request.save(id);
  return missionDetail(tx, deps, id);
}

export function registerMissionRoutes(app: App, deps: BackgroundDeps, accept?: MissionAcceptance) {
  const { core } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["background"];
  const collection = "/background/:agentId/missions";
  const item = "/missions/:id";
  const bot = z.strictObject({ agentId: Id });
  const params = z.strictObject({ id: Id });
  const response = { 200: MissionView };
  app.get(
    collection,
    {
      ...user,
      schema: { tags, params: bot, querystring: BackgroundListQuery, response: { 200: MissionList } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listMissions(tx, { ...deps, req }, req.params.agentId, req.query),
      );
    },
  );
  app.post(
    collection,
    { ...user, schema: { tags, params: bot, body: MissionCreate, response: { 201: MissionView } } },
    async (req, reply) => {
      const view = await core.db.withTenant(tenant(req), async (tx) => {
        const m = await proposeMission(tx, { ...deps, req }, req.params.agentId, req.body);
        return missionDetail(tx, deps, m.id);
      });
      return reply.code(201).send(view);
    },
  );
  app.get(item, { ...user, schema: { tags, params, response } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), (tx) => missionDetail(tx, { ...deps, req }, req.params.id));
  });
  app.patch(item, { ...user, schema: { tags, params, body: MissionEdit, response } }, async (req) =>
    core.db.withTenant(tenant(req), (tx) => editMission(tx, { ...deps, req }, req.params.id, req.body)),
  );
  app.post(
    `${item}/decisions`,
    { ...user, schema: { tags, params, body: MissionDecision, response } },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) =>
        decideMission(tx, { ...deps, req }, req.params.id, req.body, accept),
      ),
  );
}
