import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("refuses a changed record on the return event, never repeating uncertain or malformed output", async () => {
  const f = get(),
    s = await prepareLookup(f, 22);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const request = await s.request(event);
  await ok(decideAs(f, f.marta, request.id, "approved"));
  const returned = await s.returned(request.card_message_id);
  expect((await s.call(returned, { arguments: { id: 17 } })).status).not.toBe(200);
  expect(await f.stats()).toBe(0);
  const run = await s.call(returned);
  expect(run.status).toBe(502);
  expect(JSON.stringify(run.data)).not.toContain("unexpected");
  expect((await s.call(returned)).status).not.toBe(200);
  expect(await f.stats()).toBe(1);
  expect(
    (await f.su.query("select e.result from app.adaptive_effects e where e.event_id=$1", [returned])).rows,
  ).toEqual([{ result: "failed" }]);
  expect((await s.call(await s.next())).code).toBe("approval_required");
}, 120000);
