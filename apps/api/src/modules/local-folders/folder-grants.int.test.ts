import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

let stack: TestStack, seed: pg.Client, owner: TestClient, admin: TestClient, origin: FakeDevice;
let ownerId: string, org: string, device: string, token: string, jwt: string;
const folderId = randomUUID(),
  agentId = randomUUID(),
  alias = "Private notes";
const list = "/api/v1/local-folders";
const push = (auth: string, body: unknown) =>
  fetch(stack.baseUrl + "/api/v1/runtime/local-folders/consent", {
    method: "POST",
    headers: {
      "x-ocw-folder-link": stack.built.deviceHub.folderConnection(device)?.id ?? "",
      Authorization: "Bearer " + auth,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
function registration(revision: number, rights: string[]) {
  return {
    folderId,
    alias,
    nonce: randomUUID(),
    revision,
    grants: [{ agentId, requesterId: ownerId, rights }],
  };
}
beforeAll(async () => {
  stack = await startTestStack();
  seed = new pg.Client({ connectionString: stack.db.migratorUrl });
  await seed.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    name: "Admin Owner",
    email: "admin@example.test",
    password: "synthetic-password-for-test",
    token: TEST_SETUP_TOKEN,
    orgName: "Synthetic",
  });
  expect(setup.status).toBe(200);
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "taylor@example.test",
    "Taylor",
    "developer",
  ));
  ({ deviceId: device, token } = await pairDevice(stack, owner, "Laptop"));
  org = (await seed.query("select organization_id from app.devices where id=$1", [device])).rows[0]
    .organization_id;
  await seed.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values($1,$2,'Shared','shared','x','mock','test','ready')",
    [agentId, org],
  );
  origin = await FakeDevice.connect(stack.baseUrl, token, [], {
    host: "desktop",
    folders: { source: { version: 1, write: true } },
  });
  jwt = await FakeDevice.exchange(stack.baseUrl, token);
}, 240000);
afterAll(async () => {
  await origin?.close();
  await seed?.end();
  await stack?.stop();
});
it("registers only a current source JWT and exposes the alias solely to its user", async () => {
  const body = registration(1, ["read", "write"]);
  expect((await push(token, body)).status).toBe(401);
  expect((await push(jwt, { ...body, path: "/synthetic" })).status).toBe(400);
  const r = await push(jwt, body);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ folderId, revision: 1, grants: body.grants });
  expect((await push(jwt, body)).status).toBe(200);
  expect((await owner.request("GET", list)).body).toMatchObject({
    folders: [{ folderId, alias, revision: 1, online: true }],
  });
  expect((await admin.request("GET", list)).body).toEqual({ folders: [] });
  expect((await admin.request("GET", list + "/desktop/" + device)).status).toBe(404);
  expect((await owner.request("GET", list + "/desktop/" + device)).body).toMatchObject({
    deviceId: device,
    ownerId,
    agents: expect.arrayContaining([{ agentId, name: "Shared" }]),
  });
});
it("orders server withdrawal before stale reconnects and writes a private tombstone", async () => {
  const action = { agentId, revision: 1, rights: ["read"] };
  expect((await admin.request("PATCH", list + "/" + folderId, action)).status).toBe(404);
  const competing = await Promise.all([
    owner.request("PATCH", list + "/" + folderId, action),
    owner.request("PATCH", list + "/" + folderId, action),
  ]);
  expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await push(jwt, registration(2, ["read", "write"]))).status).toBe(409);
  expect(
    (
      await owner.request("PATCH", list + "/" + folderId, {
        ...action,
        revision: 2,
        rights: ["read", "write"],
      })
    ).status,
  ).toBe(409);
  expect((await owner.request("DELETE", list + "/" + folderId, { revision: 2 })).status).toBe(200);
  expect((await push(jwt, registration(4, ["read", "write"]))).status).toBe(409);
  expect((await owner.request("GET", list)).body).toEqual({ folders: [] });
  const events = await seed.query(
    "select actor_id,device_id,resource_id,action,result,metadata from app.audit_events where action like 'local_folder.%'",
  );
  expect(events.rowCount).toBeGreaterThan(2);
  expect(JSON.stringify(events.rows)).not.toContain(alias);
  expect(JSON.stringify(events.rows)).not.toContain("synthetic");
  expect(events.rows.some((e) => e.result === "denied")).toBe(true);
  const invalidations = await seed.query(
    "select stream_id,payload from app.stream_events where type='local_folder.updated'",
  );
  expect(invalidations.rows.length).toBeGreaterThan(0);
  for (const row of invalidations.rows) {
    expect(row.stream_id).toBe("user:" + ownerId);
    expect(Object.keys(row.payload).sort()).toEqual(["folderId", "revision"]);
  }
});
