import { randomUUID } from "node:crypto";
import { CompanyDesk, CoordinationInbox } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
const path = "/api/v1/company-processes";
const steps = [
  { work: "Prepare laptop", stage: 1, role: "IT", hours: 24, when: "internal" },
  { work: "Prepare induction", stage: 1, role: "HR", hours: 12, when: "always" },
  { work: "Schedule welcome", stage: 2, role: "Lead", hours: 48, when: "always" },
];
function setup() {
  const { s } = f.get();
  const post = (body: unknown, who = s.victor) => who.request("POST", path, body) as Promise<Res>;
  const read = async (who = s.victor) =>
    CompanyDesk.parse(await ok(who.request("GET", path) as Promise<Res>));
  const write = async (body: unknown) => CompanyDesk.parse(await ok(post(body)));
  const decide = (who: typeof s.sam, id: string, action: string, version: number, note = "") =>
    ok(who.request("POST", "/api/v1/coordination/" + id, { action, version, note }) as Promise<Res>);
  const publish = { action: "publish", name: "Induction", unitId: null, version: 0, steps };
  return { s, read, write, post, decide, publish };
}
it("pins a reviewed definition and opens the next stage exactly once after parallel verification", async () => {
  const { s, read, write, post, decide, publish } = setup();
  expect((await post(publish, s.sam)).status).toBe(403);
  const definition = (await write(publish)).definitions[0]!;
  expect((await read(s.eve)).definitions).toHaveLength(0);
  const start = {
    action: "start",
    definitionId: definition.id,
    version: 1,
    requestId: randomUUID(),
    reference: "REF-77",
    variant: "internal",
    recipients: [s.samId, s.alexId, s.samId],
  };
  expect((await post({ ...start, recipients: [s.samId, s.eveId, s.samId] })).status).toBe(404);
  const run = (await write(start)).runs[0]!;
  expect((await write(start)).runs).toEqual([run]);
  expect((await post({ ...start, reference: "new" })).status).toBe(409);
  expect(run.steps.map((x) => x.state)).toEqual(["requested", "requested", null]);
  expect((await read(s.sam)).runs).toEqual([]);
  expect((await read(s.eve)).runs).toEqual([]);
  const inbox = async () =>
    CoordinationInbox.parse(await ok(s.sam.request("GET", "/api/v1/coordination") as Promise<Res>));
  expect(JSON.stringify(await inbox())).not.toContain("Prepare induction");
  await write({ ...publish, version: 1, steps: steps.slice(1) });
  expect((await post({ ...start, requestId: randomUUID() })).status).toBe(409);
  const ids = run.steps.map((step) => step.caseId!);
  for (const [i, who] of [s.sam, s.alex].entries()) {
    await decide(who, ids[i]!, "accept", 1);
    await decide(who, ids[i]!, "submit", 2, "Receipt");
  }
  expect((await read()).runs[0]?.steps[2]?.caseId).toBeNull();
  await Promise.all(ids.slice(0, 2).map((id) => decide(s.victor, id, "verify", 3)));
  const current = (await read()).runs[0]!;
  expect(current.steps.map((x) => x.state)).toEqual(["verified", "verified", "requested"]);
  expect(current.definitionVersion).toBe(1);
  expect((await inbox()).cases.filter((x) => x.subject.includes("Schedule welcome"))).toHaveLength(1);
  const last = current.steps[2]!.caseId!;
  await decide(s.sam, last, "accept", 1);
  await decide(s.sam, last, "submit", 2, "Booked");
  await decide(s.victor, last, "verify", 3);
  expect((await read()).runs[0]?.status).toBe("completed");
});
it("skips internal-only steps, reassigns only uncommitted work and records cancellation recovery", async () => {
  const { s, write, post, decide, publish } = setup();
  const definition = (await write({ ...publish, name: "Services" })).definitions.find(
    (x) => x.name === "Services",
  )!;
  const run = (
    await write({
      action: "start",
      definitionId: definition.id,
      version: 1,
      requestId: randomUUID(),
      reference: "REF-78",
      variant: "external",
      recipients: [s.samId, s.alexId],
    })
  ).runs.find((r) => r.reference === "REF-78")!;
  expect(run.steps).toHaveLength(2);
  const replace = {
    action: "replace",
    runId: run.id,
    version: 1,
    index: 0,
    recipientId: s.alexId,
    caseVersion: 1,
  };
  expect((await post(replace, s.sam)).status).toBe(404);
  const next = (await write(replace)).runs.find((x) => x.id === run.id)!;
  expect((await post(replace)).status).toBe(409);
  await decide(s.alex, next.steps[0]!.caseId!, "accept", 1);
  expect((await post({ ...replace, recipientId: s.samId, version: 2, caseVersion: 2 })).status).toBe(409);
  const cancel = { action: "cancel", runId: run.id, version: 2, caseVersions: [2, null] };
  expect((await post({ ...cancel, caseVersions: [1, null] })).status).toBe(409);
  expect((await write(cancel)).runs.find((x) => x.id === run.id)?.status).toBe("recovery");
  const after = await write({
    action: "reconcile",
    runId: run.id,
    version: 3,
    receipt: "Cancellation reviewed with IT, receipt 77",
  });
  expect(after.runs.find((x) => x.id === run.id)?.status).toBe("cancelled");
});

it("checks unit access again at release and resumes the pinned work only after restoration", async () => {
  const { s, write, read, post, decide, publish } = setup();
  const unit = await ok(
    s.victor.request("POST", "/api/v1/units", {
      name: "Installation",
      kind: "department",
      parentId: null,
    }) as Promise<Res>,
  );
  const join = () =>
    ok(
      s.victor.request("POST", `/api/v1/units/${unit.id}/members`, {
        userId: s.victorId,
        role: "lead",
      }) as Promise<Res>,
    );
  await join();
  const def = (await write({ ...publish, name: "Assembly", unitId: unit.id })).definitions.find(
    (d) => d.unitId === unit.id,
  )!;
  expect((await read(s.sam)).definitions.some((d) => d.id === def.id)).toBe(false);
  const start = {
    action: "start",
    definitionId: def.id,
    version: 1,
    requestId: randomUUID(),
    variant: "external",
    recipients: [s.samId, s.alexId],
    reference: "REF-79",
  };
  const run = (await write(start)).runs.find((r) => r.reference === "REF-79")!;
  const id = run.steps[0]!.caseId!;
  await decide(s.sam, id, "accept", 1);
  await decide(s.sam, id, "submit", 2, "Approved");
  await s.su.query("delete from app.unit_memberships where unit_id=$1 and user_id=$2", [unit.id, s.victorId]);
  await decide(s.victor, id, "verify", 3);
  const blocked = (await read()).runs.find((r) => r.id === run.id)!;
  expect(blocked.status).toBe("blocked");
  expect(blocked.steps[1]!.caseId).toBeNull();
  expect((await post({ ...start, requestId: randomUUID() })).status).toBe(404);
  await join();
  const resume = { action: "resume", runId: run.id, version: blocked.version };
  expect((await write(resume)).runs.find((r) => r.id === run.id)?.steps[1]?.state).toBe("requested");
  expect((await post(resume)).status).toBe(409);
});

it("handles concurrent starts, loss of a reply and a retry without duplicating the handoff", async () => {
  const { s, write, read, publish } = setup();
  const def = (await write({ ...publish, name: "Review service" })).definitions.find(
    (d) => d.name === "Review service",
  )!;
  const start = {
    action: "start",
    definitionId: def.id,
    version: 1,
    requestId: randomUUID(),
    variant: "external",
    recipients: [s.samId, s.alexId],
    reference: "REF-80",
  };
  await Promise.all([write(start), write(start)]);
  await write(start);
  const matches = (await read()).runs.filter((r) => r.reference === "REF-80");
  expect(matches).toHaveLength(1);
  const cancelled = await write({
    action: "cancel",
    runId: matches[0]!.id,
    version: 1,
    caseVersions: [1, null],
  });
  expect(cancelled.runs.find((r) => r.id === matches[0]!.id)?.status).toBe("cancelled");
  const effects = await s.su.query(
    "select state from app.coordination_cases where subject like 'REF-80%' and sender_id=$1",
    [s.victorId],
  );
  expect(effects.rows).toEqual([{ state: "withdrawn" }]);
});

it("allows independent companies to publish the same label under unrelated rules", async () => {
  const { s, read, post, publish, write } = setup();
  const name = "Local handover";
  const operations = (await write({ ...publish, name })).definitions.find((d) => d.name === name)!;
  const serviceRules = [
    { work: "Confirm the signed brief", stage: 1, role: "Accounts", hours: 4, when: "always" },
  ];
  const services = CompanyDesk.parse(await ok(post({ ...publish, name, steps: serviceRules }, s.eve)));
  expect(services.definitions.filter((d) => d.name === name)).toHaveLength(1);
  const other = services.definitions.find((d) => d.name === name)!;
  expect(other.id).not.toBe(operations.id);
  expect(other.editions).toEqual([serviceRules]);
  expect((await read()).definitions.find((d) => d.name === name)).toEqual(operations);
  expect(
    (
      await post({
        action: "start",
        definitionId: other.id,
        version: 1,
        requestId: randomUUID(),
        reference: "NO-SEND",
        variant: "external",
        recipients: [s.samId],
      })
    ).status,
  ).toBe(404);
});
