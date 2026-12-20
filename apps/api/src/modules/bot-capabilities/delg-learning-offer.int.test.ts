import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";

const get = adaptiveFixture();
it("offers the additional approval only for the submitted connector after owner consent", async () => {
  const f = get(),
    s = await prepareLookup(f);
  const flags = async (eventId: string) =>
    (await f.su.query("select tool_flags from app.agent_turns where event_id=$1", [eventId])).rows[0]
      .tool_flags as Record<string, { approval?: string }>;
  const ordinary = await flags(await s.next());
  expect(ordinary[s.tool]).toBeDefined();
  expect(ordinary[s.tool]?.approval).toBeUndefined();
  await s.consent();
  const eventId = await s.next();
  const enrolled = await flags(eventId);
  expect(enrolled[s.tool]?.approval).toBe("always");
  delete enrolled[s.tool];
  delete ordinary[s.tool];
  expect(enrolled).toEqual(ordinary);
  expect((await s.call(eventId, { arguments: undefined })).status).not.toBe(200);
  expect((await s.call(eventId, { account: "foreign" })).status).not.toBe(200);
  expect(await f.stats()).toBe(0);
}, 120000);
