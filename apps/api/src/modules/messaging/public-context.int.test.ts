import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, boundedModel, incoming, withOperation } from "./testing";

const fixture = boundedModel();
it("keeps unrelated contact history, internal prompts and all tools out of the serialized request", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [
    incoming("PRIVATE_CANARY", Date.now(), { peer: "222222@s.whatsapp.net" }),
    incoming("Ticket"),
  ]);
  await withOperation(s, lease.linkId, async (generate) => {
    expect((await generate()).body?.state).toBe("queued");
  });
  const call = fixture.calls[0] ?? "";
  expect(fixture.calls).toHaveLength(1);
  for (const forbidden of [
    "PRIVATE_CANARY",
    s.org,
    s.member.userId,
    s.admin.userId,
    "tools",
    "tool_choice",
    "@s.whatsapp.net",
    "Fixture",
  ])
    expect(call.includes(forbidden)).toBe(false);
  for (const required of ["Ticket information", "outside_content", "Only discuss tickets."])
    expect(call.includes(required)).toBe(true);
  expect(JSON.parse(call).max_tokens).toBe(512);
});
