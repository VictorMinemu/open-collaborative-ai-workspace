import { randomUUID } from "node:crypto";
import { LOCAL_FOLDER_FLAGS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { availableRoots } from "../local-folders";
import { type FolderStack, folderStack } from "../local-folders/testing";

let f: FolderStack;
beforeAll(async () => {
  f = await folderStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
async function offer() {
  // The fixture starts with a tools turn. Let the cell close it so the next
  // private message is delivered now, not held in the owner's queue.
  await finishFixtureTurns(f.stack, f.seed, f.conversationId, f.agentId);
  const msg = await f.owner.request("POST", `/api/v1/conversations/${f.conversationId}/messages`, {
    body: "Check private access",
  });
  expect(msg.status).toBeLessThan(300);
  const messageId = (msg.body as { id: string }).id;
  const row = await f.seed.query(
    "select payload from app.stream_events where payload->'message'->>'id'=$1 and payload->'turn' is not null",
    [messageId],
  );
  return row.rows.map((r) => r.payload.turn);
}
it("offers only rights on a live granted private turn, with no root or alias in the offer", async () => {
  const turns = await offer();
  expect(turns).toHaveLength(1);
  const turn = turns[0];
  expect(turn.tools).toContain("ocw_local_folder");
  expect(turn.toolFlags.ocw_local_folder).toEqual(LOCAL_FOLDER_FLAGS);
  expect(turn.localFolder).toEqual({ rights: f.registration.grants[0]!.rights });
  expect(JSON.stringify(turn)).not.toContain(f.folderId);
  expect(JSON.stringify(turn)).not.toContain(f.registration.alias);
});
it("never offers a named grant to a second bot, tenant or replacement connection", async () => {
  const otherId = randomUUID();
  await f.seed.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values($1,$2,'Other','other','x','mock','test','ready')",
    [otherId, f.organizationId],
  );
  const roots = (agentId: string, tenant = f.tenant) =>
    f.core.db.withTenant(tenant, (tx) => availableRoots(tx, f.services, agentId));
  expect(await roots(otherId)).toEqual([]);
  expect(await roots(f.agentId, { ...f.tenant, organizationId: randomUUID() })).toEqual([]);
  expect(await roots(f.agentId, { ...f.tenant, userId: randomUUID() })).toEqual([]);
  f.origin = await f.connect();
  expect(await roots(f.agentId)).toEqual([]);
  const turns = await offer();
  expect(turns).toHaveLength(1);
  expect(turns[0].tools).not.toContain("ocw_local_folder");
  expect(turns[0]).not.toHaveProperty("localFolder");
  expect((await f.post("consent", f.registration)).status).toBe(200);
  expect(await roots(f.agentId)).toHaveLength(1);
});
