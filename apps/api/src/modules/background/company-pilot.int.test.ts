import { randomUUID } from "node:crypto";
import { CompanyDesk, type CompanyStep } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
const path = "/api/v1/company-processes";
const examples: { name: string; steps: CompanyStep[] }[] = [
  {
    name: "Operations",
    steps: [
      { stage: 1, role: "Purchasing", work: "Confirm the delivery slot", hours: 8, when: "always" },
      { stage: 2, role: "Installation", work: "Check equipment on site", hours: 24, when: "always" },
    ],
  },
  {
    name: "Services",
    steps: [
      { stage: 1, role: "Service", work: "Confirm the scope", hours: 4, when: "always" },
      { stage: 2, role: "Account", work: "Review the handover record", hours: 12, when: "always" },
    ],
  },
];

// These are controlled synthetic journeys. The test measures effects and boundaries,
// not elapsed human time or the performance of a particular language model.
it.each(examples)(
  "runs 20 $name journeys without false closure or duplicate requests",
  async ({ name, steps }) => {
    const { s } = f.get();
    const write = async (input: unknown) =>
      CompanyDesk.parse(await ok(s.victor.request("POST", path, input) as Promise<Res>));
    const def = (await write({ action: "publish", name, unitId: null, steps, version: 0 })).definitions.find(
      (d) => d.name === name,
    )!;
    for (let i = 1; i <= 20; i++) {
      const reference = name + "-" + i;
      const people = i % 2 ? [s.sam, s.alex] : [s.alex, s.sam];
      const recipients = i % 2 ? [s.samId, s.alexId] : [s.alexId, s.samId];
      const input = {
        action: "start",
        reference,
        definitionId: def.id,
        variant: "internal",
        recipients,
        version: 1,
        requestId: randomUUID(),
      };
      const getRun = (desk: CompanyDesk) => desk.runs.find((r) => r.reference === reference)!;
      const run = getRun(await write(input));
      if (i % 4 === 0) expect(getRun(await write(input))).toEqual(run);
      expect(run.steps.map((s) => s.state)).toEqual(["requested", null]);
      const read = async () =>
        getRun(CompanyDesk.parse(await ok(s.victor.request("GET", path) as Promise<Res>)));
      let current = run;
      for (const [j, person] of people.entries()) {
        const step = current.steps[j]!;
        const decide = (who: typeof s.sam, action: string, version: number, note = "") =>
          who.request("POST", "/api/v1/coordination/" + step.caseId, {
            action,
            version,
            note,
          }) as Promise<Res>;
        expect(step.recipientId).toBe(recipients[j]);
        expect(step.state).toBe("requested");
        expect((await decide(s.victor, "accept", 1)).status).toBe(409);
        await ok(decide(person, "accept", 1));
        await ok(decide(person, "submit", 2, "Receipt " + reference));
        expect((await decide(person, "verify", 3)).status).toBe(409);
        const before = await read();
        expect(before.status).toBe("active");
        if (!j) expect(before.steps[1]?.caseId).toBeNull();
        if (i % 5 === 0 && j === 1) {
          await ok(decide(s.victor, "revise", 3, "Please attach the signed receipt"));
          expect((await decide(s.victor, "verify", 3)).status).toBe(409);
          await ok(decide(person, "submit", 4, "Signed receipt " + reference));
          await ok(decide(s.victor, "verify", 5));
        } else await ok(decide(s.victor, "verify", 3));
        current = await read();
      }
      expect(current.status).toBe("completed");
      expect(current.steps.map((s) => s.state)).toEqual(["verified", "verified"]);
    }
    const effects = await s.su.query(
      "select state,count(*)::int as n from app.coordination_cases where sender_id=$1 and subject like $2 group by state",
      [s.victorId, name + "-%"],
    );
    expect(effects.rows).toEqual([{ state: "verified", n: 40 }]);
  },
  180000,
);
