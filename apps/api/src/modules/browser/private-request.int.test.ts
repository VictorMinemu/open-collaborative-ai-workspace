import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { aliasInput, saveProfile, testOrigin } from "../../testing-profiles";
import { liveSocket, waitFor } from "./live-testing";
import {
  askPrivate,
  browserPassword,
  privatePath,
  privateStack,
  takePrivate,
  unknownLink,
} from "./private-testing";

const setup = privateStack();
it("refuses a guessed or stale sign-in link and does not upgrade a manual lease", async () => {
  const l = setup(),
    { s } = l;
  const path = `${privatePath}/options`;
  const link = unknownLink();
  expect((await s.sam.request("POST", path, link)).status).toBe(403);
  const { contextId, messageId } = await askPrivate(l);
  const legacy = await liveSocket(s.stack.baseUrl, await s.sam.token(), contextId, { countOnly: true });
  try {
    legacy.send({ type: "take" });
    const lease = await waitFor(() => legacy.json.find((r) => r.type === "lease"));
    expect(lease).not.toHaveProperty("privateId");
    expect((await s.sam.request("POST", path, { ...link, messageId, contextId })).status).toBe(403);
    legacy.send({ type: "release" });
    await waitFor(() => legacy.json.find((r) => r.type === "state" && r.state === "paused"));
  } finally {
    legacy.close();
  }
});

it("binds a single card, holder socket, member, tenant and profile to one two-minute reservation", async () => {
  const l = setup(),
    { s } = l;
  const id = await saveProfile(s.sam, aliasInput(), browserPassword);
  const { contextId, messageId, requestId } = await askPrivate(l);
  const { socket, leaseId } = await takePrivate(l, contextId);
  const second = await liveSocket(s.stack.baseUrl, await s.sam.token(), contextId, { countOnly: true });
  try {
    second.send({ type: "take", privateVersion: 1 });
    expect((await waitFor(() => second.json.find((r) => r.type === "refused"))).reason).toBe("someone_else");
    const link = { contextId, messageId, leaseId };
    const options = `${privatePath}/options`;
    for (const other of [s.victor, s.eve, s.alex])
      expect((await other.request("POST", options, link)).status).toBe(403);
    for (const bad of [{ leaseId: randomUUID() }, { messageId: randomUUID() }, { contextId: randomUUID() }])
      expect([403, 404, 409]).toContain((await s.sam.request("POST", options, { ...link, ...bad })).status);
    const list = await s.sam.request("POST", options, link);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ origin: testOrigin, profiles: [{ id, access: "personal" }] });
    expect(JSON.stringify(list.body)).not.toMatch(/secretId|username|password|recipientIds/);
    const hold = () =>
      s.sam.request("POST", `${privatePath}/hold`, { ...link, profileId: id, expectedRevision: 1 });
    const results = await Promise.all([hold(), hold()]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const rows = (await s.su.query("select * from app.signin_private_holds where context_id=$1", [contextId]))
      .rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      profile_id: id,
      request_id: requestId,
      agent_id: s.scoutId,
      user_id: s.samId,
      revision: 1,
      state: "private",
    });
    expect(Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at)).toBeLessThanOrEqual(120000);
    expect(
      (await s.sam.request("POST", `${privatePath}/cancel`, { ...link, generation: rows[0].generation }))
        .status,
    ).toBe(200);
  } finally {
    socket.close();
    second.close();
  }
});

it("never trusts a member-supplied origin or allows another host after the request", async () => {
  const l = setup(),
    { s } = l;
  const id = await saveProfile(s.sam, aliasInput(), browserPassword);
  const { contextId, messageId } = await askPrivate(l, "https://other.example");
  const { socket, leaseId } = await takePrivate(l, contextId);
  try {
    const link = { contextId, messageId, leaseId };
    expect((await s.sam.request("POST", `${privatePath}/options`, link)).body).toEqual({ status: "manual" });
    const choose = () =>
      s.sam.request("POST", `${privatePath}/hold`, { ...link, profileId: id, expectedRevision: 1 });
    expect((await choose()).status).toBe(409);
    await s.su.query("update app.browser_contexts set host='signin.ocw.test' where id=$1", [contextId]);
    expect((await choose()).status).toBe(409);
    expect(
      (await s.su.query("select id from app.signin_private_holds where context_id=$1", [contextId])).rowCount,
    ).toBe(0);
  } finally {
    socket.close();
  }
});
