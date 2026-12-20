import { expect, it } from "vitest";
import { useHelperApproval } from "../../testing-helper-approval";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";

const run = useHelperApproval();
it("does not let a sibling take a matching action from an approved helper before, during or after consumption", () =>
  run(async ({ core, ask, call, parent, decide, request }) => {
    const { p, launch } = await parent();
    const a = await launch("First"),
      b = await launch("Second");
    const [x, y] = await Promise.all([ask(a), ask(b)]);
    expect(x).not.toBe(y);
    expect((await request(x)).action_hash).not.toBe((await request(y)).action_hash);
    expect((await decide(x)).status).toBe(200);
    expect((await call(b)).status).not.toBe(200);
    const next = await dispatchTestHelper(core, p, a.input.laneId);
    await next.accepted();
    const [right, wrong] = await Promise.all([call(next), call(b)]);
    expect(right.status, JSON.stringify(right.body)).toBe(200);
    expect(wrong.status).not.toBe(200);
    expect((await request(y)).status).toBe("pending");
    expect((await request(x)).status).toBe("applied");
    expect((await call(b)).status).not.toBe(200);
    expect((await p.stopAs(b.input.laneId)).status).toBe(200);
    expect((await request(y)).status).not.toBe("pending");
    expect((await decide(y)).status).not.toBe(200);
  }));
it("stops an approved return before its job starts and expires a separate private grant before admission", () =>
  run(async ({ s, core, ask, decide, parent, request }) => {
    const { p, launch } = await parent();
    const a = await launch("Stopped"),
      b = await launch("Expired");
    const x = await ask(a, "Stop this"),
      y = await ask(b, "Expire this");
    for (const id of [x, y]) expect((await decide(id)).status).toBe(200);
    await p.stopAs(a.input.laneId);
    await s.su.query("update app.approval_requests set decided_at=now()-interval '1 hour' where id=$1", [y]);
    await core.jobs.drain("background.helper");
    for (const h of [a, b]) expect(await helperRecords(p, h.input.laneId)).toHaveLength(1);
    expect((await request(x)).consumed_at).toBeNull();
    expect((await request(y)).consumed_at).toBeNull();
  }));
