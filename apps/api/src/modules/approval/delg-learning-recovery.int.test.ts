import { randomUUID } from "node:crypto";
import { AdaptiveList } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath as path, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";
import { runAdaptiveSweep } from "./adaptive-sweep";

const get = adaptiveFixture();

it("never promotes an empty period or releases a veto, even after a repeated clock tick", async () => {
  const f = get(),
    s = await prepareLookup(f),
    core = f.stack.built.core;
  const enrolled = await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const request = await s.request(event);
  await ok(decideAs(f, f.luis, request.id, "denied"));
  const revision = enrolled.revision;
  const ruleId = s.ruleId;
  expect(
    (await f.sam.request("POST", `${path}/undo`, { ruleId, revision, activationId: randomUUID() })).status,
  ).toBe(409);
  for (let i = 0; i < 2; i++) {
    expect(await runAdaptiveSweep(core)).toBe(0);
    const status = AdaptiveList.parse(await ok(f.sam.request("GET", path)));
    expect(status.items[0]).toMatchObject({ state: "held", holdReason: "denied", activationId: null });
    expect(
      (await f.victor.request("POST", `${path}/activate/preview`, { ruleId, revision, durationDays: 1 }))
        .status,
    ).toBe(409);
  }
  await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) => {
    expect((await tx.execute(sql`select * from app.due_adaptive()`)).rows).toHaveLength(0);
    expect(
      (await tx.execute(sql`select app.expire_adaptive('claim',${randomUUID()}) as expired`)).rows,
    ).toEqual([{ expired: false }]);
  });
  expect((await s.call(await s.next())).code).toBe("approval_denied");
  expect(await f.stats()).toBe(0);
}, 120000);
