import { expect, it } from "vitest";
import { ownerPath } from "../../testing-external-mcp";
import { linkFixture } from "../../testing-mcp-links";

const setup = linkFixture();
it("binds a confidential, fresh identity proof to the same browser session and clean return, with no grant until consent", async () => {
  const { f, server, read, begin, approve, finish } = setup();
  const url = await begin();
  const q = url.searchParams;
  expect(q.get("client_id")).toBe(server.policy.profile.linking.id);
  expect(q.has("nonce") && q.has("state") && q.has("code_challenge")).toBe(true);
  expect(q.get("resource")).toBe(server.policy.resource);
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("max_age")).toBe("0");
  const back = await approve(url);
  const before = server.counts.token;
  await finish(back, f.luis);
  expect(server.counts.token).toBe(before);
  expect((await read(f.luis)).pending).toBeNull();
  await finish(back);
  expect(server.counts.token).toBe(before + 1);
  const view = await read();
  expect(view.pending?.status).toBe("verified");
  expect(view.grants).toHaveLength(0);
  expect(JSON.stringify(view).includes(server.subject)).toBe(false);
  await finish(back);
  expect(server.counts.token).toBe(before + 1);
  const captured = f.stack.logs.join("");
  expect(
    [server.subject, q.get("state"), back.searchParams.get("code"), q.get("nonce")].some(
      (val) => !!val && captured.includes(val),
    ),
  ).toBe(false);
  expect((await f.sam.request("DELETE", `${ownerPath}/pending/${view.pending!.id}`)).status).toBe(200);
  expect((await read()).pending).toBeNull();
});
it("denies wrong state, wrong issuer, mixed codes, different subjects, old identity or nonce, and canceled returns", async () => {
  const { f, server, read, begin, approve, finish } = setup();
  for (const field of ["state", "iss", "code"]) {
    const back = await approve(await begin());
    back.searchParams.set(field, "different");
    await finish(back);
    expect((await read()).pending?.status).not.toBe("verified");
  }
  for (const change of [{ nonce: "wrong" }, { sub: server.other }, { auth_time: 1 }, { aud: "desktop-1" }]) {
    server.controls.identity = change;
    await finish(await approve(await begin()));
    expect((await read()).pending?.status).not.toBe("verified");
  }
  server.controls.identity = {};
  const back = await approve(await begin());
  const pending = (await read()).pending!;
  expect((await f.sam.request("DELETE", `${ownerPath}/pending/${pending.id}`)).status).toBe(200);
  await finish(back);
  expect((await read()).pending).toBeNull();
  const invalid = await f.sam.request("POST", `${ownerPath}/link`, {
    clientId: "desktop-1",
    subject: server.subject,
    generation: 1,
    expectedRevision: 1,
  });
  expect(invalid.status).toBe(400);
});
