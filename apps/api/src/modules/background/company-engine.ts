import { randomUUID } from "node:crypto";
import { agreedDeadline, CoordinationEvent, type DepartmentStep } from "@ocw/contracts";
import {
  coordinationCases as cases,
  companyProcedures,
  orgMembers,
  orgUnits,
  departmentRuns as runs,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { conflict, notFound } from "../../lib/errors";
import { unitResource } from "../organization";
import type { BackgroundDeps } from "./access";
import { notifyCoordination } from "./coordination-events";

export type Run = typeof runs.$inferSelect;
type Case = typeof cases.$inferSelect;
export const stale = () => conflict("The reviewed process changed. Review the latest version.");
export async function eligible(tx: Tx, recipients: string[]) {
  const ids = [...new Set(recipients)];
  const { userId } = tenantOf(tx);
  if (!ids.length || !userId || ids.includes(userId)) return false;
  const members = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, ids), isNull(orgMembers.deactivatedAt)))
    .orderBy(orgMembers.userId)
    .for("share");
  return members.length === ids.length;
}
export async function casesFor(tx: Tx, list: Run[], lock = false) {
  const ids = list.flatMap((r) => r.steps.flatMap((s) => (s.caseId ? [s.caseId] : [])));
  if (!ids.length) return new Map<string, Case>();
  const query = tx.select().from(cases).where(inArray(cases.id, ids)).orderBy(cases.id);
  const rows = await (lock ? query.for("update") : query);
  if (rows.length !== ids.length) throw notFound();
  return new Map(rows.map((c) => [c.id, c]));
}
export function project(run: Run, rows: Map<string, Case>) {
  const { organizationId: _, requestId: __, ownerId: ___, recipients: ____, ...rest } = run;
  return {
    ...rest,
    createdAt: new Date(run.createdAt).toISOString(),
    updatedAt: new Date(run.updatedAt).toISOString(),
    steps: run.steps.map((s) => {
      const c = s.caseId ? rows.get(s.caseId) : null;
      return {
        ...s,
        state: c?.state ?? null,
        caseVersion: c?.version ?? null,
        dueAt: c ? agreedDeadline(CoordinationEvent.array().parse(c.events), c.dueAt) : null,
      };
    }),
  };
}
export async function record(tx: Tx, deps: BackgroundDeps, run: Run, action: string) {
  await deps.core.audit.record(tx, {
    action: "department_run." + action,
    resourceType: "department_run",
    resourceId: run.id,
    metadata: {
      version: run.version,
      status: run.status,
      definitionId: run.definitionId,
      definitionVersion: run.definitionVersion,
    },
  });
}
export async function persist(tx: Tx, deps: BackgroundDeps, run: Run, action: string) {
  const [saved] = await tx
    .update(runs)
    .set({
      version: run.version + 1,
      updatedAt: new Date().toISOString(),
      steps: run.steps,
      status: run.status,
      receipt: run.receipt,
    })
    .where(and(eq(runs.id, run.id), eq(runs.version, run.version)))
    .returning();
  if (!saved) throw stale();
  await record(tx, deps, saved, action);
}
export async function withdraw(tx: Tx, deps: BackgroundDeps, c: Case) {
  if (c.state !== "requested" && c.state !== "alternative") throw stale();
  const at = new Date().toISOString();
  const [updated] = await tx
    .update(cases)
    .set({
      state: "withdrawn",
      version: c.version + 1,
      updatedAt: at,
      events: [
        ...CoordinationEvent.array().parse(c.events),
        { at, actorId: c.senderId, action: "withdraw", note: "" },
      ],
    })
    .where(and(eq(cases.id, c.id), eq(cases.version, c.version)))
    .returning();
  if (!updated) throw stale();
  await notifyCoordination(deps.core, tx, updated, "withdraw");
}
export async function dispatch(
  tx: Tx,
  deps: BackgroundDeps,
  run: Run,
  step: DepartmentStep,
  cancellation = false,
) {
  const [row] = await tx
    .insert(cases)
    .values({
      organizationId: run.organizationId,
      senderId: run.ownerId,
      recipientId: step.recipientId,
      requestId: randomUUID(),
      subject: (cancellation ? "Cancelado / Cancelled · " : "") + run.reference + " · " + step.work,
      kind: cancellation ? "notice" : "request",
      state: cancellation ? "delivered" : "requested",
      dueAt: cancellation ? null : new Date(Date.now() + step.hours * 3600000).toISOString(),
    })
    .returning();
  if (!row) throw stale();
  if (!cancellation) step.caseId = row.id;
  await notifyCoordination(deps.core, tx, row, row.kind);
}
// Only the requester can release the next stage. A form submission, an agent draft
// and a recipient's delivery all leave that gate closed.
export async function release(tx: Tx, deps: BackgroundDeps, run: Run) {
  const rows = await casesFor(tx, [run]);
  const pending = run.steps.filter((s) => !s.caseId || rows.get(s.caseId)?.state !== "verified");
  if (!pending.length) {
    run.status = "completed";
    return;
  }
  const ready = pending.filter((s) => s.stage === pending[0]?.stage && !s.caseId);
  if (!ready.length) return;
  const [def] = await tx
    .select({ unitId: companyProcedures.unitId })
    .from(companyProcedures)
    .where(eq(companyProcedures.id, run.definitionId))
    .for("share");
  const [unit] = def?.unitId
    ? await tx
        .select({ row: orgUnits })
        .from(orgUnits)
        .innerJoin(unitMemberships, eq(unitMemberships.unitId, orgUnits.id))
        .where(and(eq(orgUnits.id, def.unitId), eq(unitMemberships.userId, run.ownerId)))
        .for("share")
    : [];
  if (
    !def ||
    (def.unitId &&
      (!unit ||
        !(
          await deps.perms.decide(
            tx,
            { kind: "user", userId: run.ownerId },
            "unit.read",
            unitResource(unit.row),
          )
        ).allowed)) ||
    !(await deps.perms.decide(tx, { kind: "user", userId: run.ownerId }, "unit.read")).allowed ||
    !(await eligible(
      tx,
      ready.map((s) => s.recipientId),
    ))
  ) {
    run.status = "blocked";
    return;
  }
  run.status = "active";
  for (const step of ready.sort((a, b) => a.recipientId.localeCompare(b.recipientId)))
    await dispatch(tx, deps, run, step);
}
export async function advanceProcesses(tx: Tx, deps: BackgroundDeps, updated: Case) {
  if (updated.state !== "verified" || updated.senderId !== tenantOf(tx).userId) return;
  const [run] = await tx
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.ownerId, updated.senderId),
        eq(runs.status, "active"),
        sql`${runs.steps} @> ${JSON.stringify([{ caseId: updated.id }])}::jsonb`,
      ),
    )
    .for("update");
  if (!run) return;
  await release(tx, deps, run);
  await persist(tx, deps, run, "advance");
}
