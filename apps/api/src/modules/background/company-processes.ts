import { applicableSteps, CompanyAction, CompanyDesk } from "@ocw/contracts";
import {
  companyProcedures as definitions,
  orgUnits,
  departmentRuns as runs,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, tenant } from "../../core";
import { badRequest, forbidden, notFound } from "../../lib/errors";
import { orgResource, unitResource } from "../organization";
import type { BackgroundDeps } from "./access";
import {
  casesFor,
  dispatch,
  eligible,
  persist,
  project,
  record,
  release,
  stale,
  withdraw,
} from "./company-engine";

function actor(tx: Tx) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  return { organizationId, ownerId: userId };
}
async function scopeList(tx: Tx, { perms }: BackgroundDeps, req: FastifyRequest) {
  const { ownerId } = actor(tx);
  const units = await tx
    .select({ unit: orgUnits })
    .from(orgUnits)
    .innerJoin(unitMemberships, eq(unitMemberships.unitId, orgUnits.id))
    .where(eq(unitMemberships.userId, ownerId));
  const scopes: CompanyDesk["scopes"] = [
    { id: null, name: "", canPublish: await perms.can(req, tx, "unit.manage", orgResource()) },
  ];
  for (const { unit } of units) {
    const resource = unitResource(unit);
    if (await perms.can(req, tx, "unit.read", resource))
      scopes.push({
        id: unit.id,
        name: unit.name,
        canPublish: await perms.can(req, tx, "unit.members.manage", resource),
      });
  }
  return scopes;
}
type Scopes = CompanyDesk["scopes"];
async function desk(tx: Tx, scopes: Scopes) {
  const list = await tx
    .select()
    .from(runs)
    .where(eq(runs.ownerId, actor(tx).ownerId))
    .orderBy(desc(runs.updatedAt));
  const rows = await casesFor(tx, list);
  const catalog = await tx
    .select({
      id: definitions.id,
      unitId: definitions.unitId,
      name: definitions.name,
      version: definitions.version,
      editions: definitions.editions,
    })
    .from(definitions)
    .orderBy(definitions.name);
  return CompanyDesk.parse({
    scopes,
    definitions: catalog.filter((d) => scopes.some((s) => s.id === d.unitId)),
    runs: list.map((run) => project(run, rows)),
  });
}
async function publish(
  tx: Tx,
  deps: BackgroundDeps,
  scopes: Scopes,
  input: Extract<CompanyAction, { action: "publish" }>,
) {
  const { organizationId } = actor(tx);
  const { unitId, name, version, steps } = input;
  if (!scopes.find((s) => s.id === unitId)?.canPublish) throw forbidden();
  const key = name.normalize("NFKC").toLowerCase();
  const [prior] = await tx
    .select()
    .from(definitions)
    .where(
      and(eq(definitions.key, key), unitId ? eq(definitions.unitId, unitId) : isNull(definitions.unitId)),
    )
    .for("update");
  if (version !== (prior?.version ?? 0) || version >= 100) throw stale();
  const [saved] = prior
    ? await tx
        .update(definitions)
        .set({ editions: [...prior.editions, steps], version: version + 1 })
        .where(eq(definitions.id, prior.id))
        .returning()
    : await tx
        .insert(definitions)
        .values({ organizationId, name, key, unitId, version: 1, editions: [steps] })
        .onConflictDoNothing()
        .returning();
  if (!saved) throw stale();
  await deps.core.audit.record(tx, {
    action: "company_procedure.publish",
    resourceType: "company_procedure",
    resourceId: saved.id,
    metadata: { version: saved.version, count: steps.length },
  });
}

async function start(
  tx: Tx,
  deps: BackgroundDeps,
  scopes: Scopes,
  input: Extract<CompanyAction, { action: "start" }>,
) {
  const { organizationId, ownerId } = actor(tx);
  const { requestId, definitionId, version, reference, variant, recipients } = input;
  const replay = async () => {
    const [prior] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.ownerId, ownerId), eq(runs.requestId, requestId)));
    if (!prior) return false;
    if (
      prior.definitionId !== definitionId ||
      prior.definitionVersion !== version ||
      prior.reference !== reference ||
      prior.variant !== variant ||
      prior.recipients.join() !== recipients.join()
    )
      throw stale();
    return true;
  };
  if (await replay()) return;
  const [def] = await tx.select().from(definitions).where(eq(definitions.id, definitionId)).for("share");
  if (!def || !scopes.some((s) => s.id === def.unitId)) throw notFound();
  if (def.version !== version) throw stale();
  const active = applicableSteps(def.editions[version - 1]!, variant);
  if (recipients.length !== active.length) throw badRequest("Choose a person for each step.");
  if (!(await eligible(tx, recipients))) throw notFound();
  const steps = active.map((step, i) => ({
    ...step,
    recipientId: recipients[i]!,
    caseId: null,
    previous: [],
  }));
  const [run] = await tx
    .insert(runs)
    .values({
      organizationId,
      ownerId,
      requestId,
      name: def.name,
      reference,
      definitionId,
      definitionVersion: version,
      variant,
      recipients,
      steps,
      status: "active",
    })
    .onConflictDoNothing()
    .returning();
  if (!run) {
    if (!(await replay())) throw stale();
    return;
  }
  await release(tx, deps, run);
  await tx.update(runs).set({ steps: run.steps, status: run.status }).where(eq(runs.id, run.id));
  await record(tx, deps, run, "start");
}

async function manage(
  tx: Tx,
  deps: BackgroundDeps,
  input: Exclude<CompanyAction, { action: "publish" | "start" }>,
) {
  const where = and(eq(runs.id, input.runId), eq(runs.ownerId, actor(tx).ownerId));
  const [snapshot] = await tx.select().from(runs).where(where);
  if (!snapshot) throw notFound();
  // Verification locks the case before the run. Match that order, then recheck the snapshot.
  const rows = await casesFor(tx, [snapshot], true);
  const [run] = await tx.select().from(runs).where(where).for("update");
  if (!run || run.version !== snapshot.version || run.version !== input.version) throw stale();
  if (input.action === "reconcile") {
    if (run.status !== "recovery") throw stale();
    run.status = "cancelled";
    run.receipt = input.receipt;
  } else {
    if (run.status !== "active" && run.status !== "blocked") throw stale();
    if (input.action === "cancel") {
      if (input.caseVersions.length !== run.steps.length) throw stale();
      run.status = "cancelled";
      for (const [i, step] of run.steps.entries()) {
        const c = step.caseId ? rows.get(step.caseId) : undefined;
        if ((c?.version ?? null) !== input.caseVersions[i]) throw stale();
        if (!c || c.state === "withdrawn" || c.state === "declined") continue;
        if (c.state === "requested" || c.state === "alternative") await withdraw(tx, deps, c);
        else {
          run.status = "recovery";
          if (await eligible(tx, [step.recipientId])) await dispatch(tx, deps, run, step, true);
        }
      }
    } else {
      if (input.action === "replace") {
        const step = run.steps[input.index];
        if (!step || step.recipientId === input.recipientId) throw stale();
        const c = step.caseId ? rows.get(step.caseId) : undefined;
        if ((c?.version ?? null) !== input.caseVersion || step.previous.length >= 30) throw stale();
        if (!(await eligible(tx, [input.recipientId]))) throw notFound();
        if (c) {
          if (c.state !== "declined" && c.state !== "withdrawn") await withdraw(tx, deps, c);
          step.previous.push(c.id);
          step.caseId = null;
        }
        step.recipientId = input.recipientId;
      } else if (run.status !== "blocked") throw stale();
      await release(tx, deps, run);
    }
  }
  await persist(tx, deps, run, input.action);
}
export function registerCompanyProcesses(app: App, deps: BackgroundDeps) {
  const { core, perms } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const schema = { tags: ["background"], response: { 200: CompanyDesk } };
  const handle = (req: FastifyRequest, input?: CompanyAction) =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "member.read");
      await perms.assertCan(req, tx, "channel.read");
      await perms.assertCan(req, tx, "unit.read");
      const scopes = await scopeList(tx, deps, req);
      if (input) {
        await perms.assertCan(req, tx, "channel.post");
        if (input.action === "publish") await publish(tx, deps, scopes, input);
        else if (input.action === "start") await start(tx, deps, scopes, input);
        else await manage(tx, deps, input);
      }
      return desk(tx, scopes);
    });
  app.get("/company-processes", { ...user, schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return handle(req);
  });
  app.post(
    "/company-processes",
    { ...user, schema: { ...schema, body: CompanyAction } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return handle(req, req.body);
    },
  );
}
