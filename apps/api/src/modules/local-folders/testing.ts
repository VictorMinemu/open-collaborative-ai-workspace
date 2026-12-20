import { randomUUID } from "node:crypto";
import type { FolderGrant } from "@ocw/contracts";
import pg from "pg";
import { expect } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";
import { createPermissionService } from "../organization";

export interface FolderTraceOptions {
  alias?: string;
  logs?: string[];
  allowBot?: boolean;
  startStack?: typeof startTestStack;
}
export async function folderStack(
  env: Record<string, string> = {},
  allowBot = true,
  options: FolderTraceOptions = {},
) {
  const cellToken = randomUUID();
  const { logs } = options;
  const stack = await (options.startStack ?? startTestStack)({
    env: { ...env, OCW_CELL_TOKEN: cellToken, ...(logs ? { LOG_LEVEL: "debug" } : {}) },
    ...(logs
      ? {
          logStream: {
            write(line: string) {
              logs.push(line);
            },
          },
        }
      : {}),
  });
  const seed = new pg.Client({ connectionString: stack.db.migratorUrl });
  const { core, deviceHub: hub, approvals } = stack.built;
  const services = {
    core,
    hub,
    approvals,
    storage: core.localFolders?.storage ?? null,
    permissions: createPermissionService(core),
  };
  const clients: FakeDevice[] = [];
  const close = async () => {
    for (const client of clients) await client.close();
    await seed.end();
    await stack.stop();
  };
  try {
    await seed.connect();
    const admin = new TestClient(stack.baseUrl);
    expect(
      (
        await admin.request("POST", "/api/v1/setup", {
          name: "Admin Owner",
          email: "admin@example.test",
          password: "synthetic-password-for-test",
          token: TEST_SETUP_TOKEN,
          orgName: "Synthetic",
        })
      ).status,
    ).toBe(200);
    const { client: owner, userId: ownerId } = await invite(
      stack,
      admin,
      "taylor@example.test",
      "Taylor",
      "developer",
    );
    const { deviceId, token } = await pairDevice(stack, owner, "Laptop");
    const organizationId: string = (
      await seed.query("select organization_id from app.devices where id=$1", [deviceId])
    ).rows[0].organization_id;
    const agentId = randomUUID(),
      folderId = randomUUID(),
      eventId = randomUUID(),
      conversationId = randomUUID();
    const tenant = { organizationId, userId: ownerId };
    const source = { host: "desktop" as const, folders: { source: { version: 1 as const, write: true } } };
    const connect = async (opts: Parameters<typeof FakeDevice.connect>[3] = source, key = token) => {
      const client = await FakeDevice.connect(stack.baseUrl, key, [], opts);
      clients.push(client);
      return client;
    };
    const origin = await connect();
    const jwt = await FakeDevice.exchange(stack.baseUrl, token);
    const post = (route: string, body: unknown, key = jwt) =>
      fetch(stack.baseUrl + "/api/v1/runtime/local-folders/" + route, {
        method: "POST",
        headers: {
          "x-ocw-folder-link": hub.folderConnection(deviceId)?.id ?? "",
          Authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    await seed.query(
      "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values($1,$2,'Shared','shared','x','mock','test','ready')",
      [agentId, organizationId],
    );
    await seed.query(
      "insert into app.conversations(id,organization_id,kind,visibility,created_by) values($1,$2,'dm','private',$3)",
      [conversationId, organizationId, ownerId],
    );
    await seed.query(
      "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id) values($1,$2,'user',$3),($1,$2,'agent',$4)",
      [organizationId, conversationId, ownerId, agentId],
    );
    const turn = async (id: string) =>
      seed.query(
        "insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,tools) values($1,$2,$3,$4,$5,'dm',uuidv7(),array['ocw_local_folder'])",
        [id, organizationId, agentId, ownerId, conversationId],
      );
    await turn(eventId);
    const grants: FolderGrant[] = [
      { agentId, requesterId: ownerId, rights: ["list", "read", "search", "write"] },
    ];
    const registration = {
      folderId,
      nonce: randomUUID(),
      revision: 1,
      grants: allowBot ? grants : [],
      alias: options.alias ?? "Test workspace",
    };
    expect((await post("consent", registration)).status).toBe(200);
    return {
      stack,
      cellToken,
      core,
      hub,
      services,
      seed,
      close,
      admin,
      owner,
      ownerId,
      deviceId,
      organizationId,
      tenant,
      agentId,
      folderId,
      conversationId,
      eventId,
      token,
      jwt,
      origin,
      post,
      connect,
      turn,
      registration,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
export type FolderStack = Awaited<ReturnType<typeof folderStack>>;
