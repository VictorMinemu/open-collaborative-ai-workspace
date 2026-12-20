import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
});
afterAll(async () => {
  await s?.stop();
});
const post = async (c: TestClient, id: string) =>
  String((await ok(c.request("POST", `/api/v1/conversations/${id}/messages`, { body: "**Earlier**" }))).id);
const copy = (c: TestClient, id: string) =>
  fetch(`${s.stack.baseUrl}/api/v1/messages/${id}/copy-message`, {
    headers: { origin: WEB_ORIGIN, cookie: c.cookieHeader },
  });
it("copies the current source, never a stale revision, attachment or concealed target, under live channel access", async () => {
  const channel = String(
    (await ok(s.victor.request("POST", "/api/v1/channels", { name: "proof", visibility: "private" }))).id,
  );
  await ok(s.victor.request("POST", `/api/v1/channels/${channel}/members`, { kind: "user", id: s.samId }));
  const id = await post(s.victor, channel);
  const initial = await copy(s.sam, id);
  expect(initial.status).toBe(200);
  expect(initial.headers.get("cache-control")).toContain("no-store");
  expect(await initial.json()).toEqual({ markdown: "**Earlier**", revision: 1 });
  await ok(
    s.victor.request("PATCH", `/api/v1/messages/${id}`, {
      body: "**Now** [label](https://example.invalid/private)",
    }),
  );
  expect(await (await copy(s.sam, id)).json()).toEqual({ markdown: "**Now** label", revision: 2 });
  await ok(s.victor.request("DELETE", `/api/v1/channels/${channel}/members/user/${s.samId}`));
  const elsewhere = String(
    (await ok(s.eve.request("POST", "/api/v1/channels", { name: "other", visibility: "private" }))).id,
  );
  const foreign = await post(s.eve, elsewhere);
  expect((await copy(s.eve, foreign)).status).toBe(200);
  for (const [actor, target] of [
    [s.sam, id],
    [s.victor, foreign],
    [s.eve, id],
    [s.victor, randomUUID()],
  ] as const)
    expect((await copy(actor, target)).status).toBe(404);
  await ok(s.victor.request("DELETE", `/api/v1/messages/${id}`));
  expect((await copy(s.victor, id)).status).toBe(404);
});
it("serves both sides of DMs and groups but refuses incomplete messages", async () => {
  for (const participants of [[s.samId], [s.samId, s.alexId]]) {
    const dm = await ok(
      s.victor.request("POST", "/api/v1/dms", {
        participants: participants.map((id) => ({ kind: "user", id })),
      }),
    );
    const id = await post(s.victor, String(dm.id));
    for (const actor of [s.victor, s.sam]) expect((await copy(actor, id)).status).toBe(200);
    await s.su.query("update app.messages set status='streaming' where id=$1", [id]);
    expect((await copy(s.sam, id)).status).toBe(404);
  }
});
