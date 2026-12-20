import { randomUUID } from "node:crypto";
import { WorkLaunchSource, type WorkOriginIntent } from "@ocw/contracts";
import { expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { resolveWorkOrigin } from "./index";

const fixture = keysFixture();
const missing = { statusCode: 404, code: "not_found", message: "Not found", details: undefined };

function origin(
  userId: string | null,
  source: WorkLaunchSource,
  intent: WorkOriginIntent = { kind: "post" },
) {
  const f = fixture();
  const core = f.stack.built.core;
  const organizationId = userId === f.eveId ? f.orgB : f.orgA;
  return core.db.withTenant({ organizationId, userId }, (tx) => resolveWorkOrigin(core, tx, source, intent));
}

async function channel(
  client: TestClient,
  options: { visibility?: "private" | "public"; layout?: "board" } = {},
) {
  const name = randomUUID();
  const res = await ok(client.request("POST", "/api/v1/channels", { name, ...options }));
  return { name, source: { kind: "channel", conversationId: String(res.id) } as const };
}

it("resolves only the exact live channel, thread root and result message", async () => {
  const f = fixture();
  const { name, source } = await channel(f.victor);
  const { conversationId } = source;
  const post = async (threadRootId?: string) =>
    String(
      (
        await ok(
          f.victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
            body: "Private root text",
            threadRootId,
          }),
        )
      ).id,
    );
  const root = await post();
  const reply = await post(root);
  const sibling = await post();
  const thread = { kind: "thread", conversationId, threadRootId: root } as const;
  const read = (source: WorkLaunchSource, messageId: string) =>
    origin(f.victorId, source, { kind: "read", messageId });
  const reviewed = await origin(f.victorId, thread);
  expect(reviewed).toEqual({ source: thread, name, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(await origin(f.victorId, thread)).toEqual(reviewed);
  expect(await origin(f.victorId, source)).toMatchObject({ source, name });
  expect(await read(thread, reply)).toEqual({
    source: thread,
    messageId: reply,
    revision: expect.any(String),
  });
  expect(await read(thread, root)).toMatchObject({ messageId: root });
  expect(await read(source, root)).toMatchObject({ messageId: root });
  await expect(read(source, reply)).rejects.toMatchObject(missing);
  await expect(read(thread, sibling)).rejects.toMatchObject(missing);
  await expect(read({ ...thread, threadRootId: sibling }, reply)).rejects.toMatchObject(missing);
  await expect(origin(f.victorId, { ...thread, threadRootId: reply })).rejects.toMatchObject(missing);
  const other = await channel(f.victor);
  await expect(
    origin(f.victorId, { ...thread, conversationId: other.source.conversationId }),
  ).rejects.toMatchObject(missing);
  await ok(f.victor.request("PATCH", `/api/v1/messages/${root}`, { body: "Revised root text" }));
  expect((await origin(f.victorId, thread)).revision).not.toBe(reviewed.revision);
  await ok(f.victor.request("DELETE", `/api/v1/messages/${reply}`));
  await expect(read(thread, reply)).rejects.toMatchObject(missing);
  await ok(f.victor.request("DELETE", `/api/v1/messages/${root}`));
  await expect(origin(f.victorId, thread)).rejects.toMatchObject(missing);
  await expect(read(thread, root)).rejects.toMatchObject(missing);
});

it("rechecks post independently of reading and changes revision on rejoining", async () => {
  const f = fixture();
  const { source } = await channel(f.victor);
  const path = `/api/v1/channels/${source.conversationId}`;
  const read = () => origin(f.samId, source, { kind: "read" });
  expect(await read()).toEqual({ source, messageId: null, revision: expect.any(String) });
  await expect(origin(f.samId, source)).rejects.toMatchObject(missing);
  await ok(f.sam.request("POST", `${path}/join`));
  const before = await origin(f.samId, source);
  await ok(f.victor.request("DELETE", `${path}/members/user/${f.samId}`));
  await expect(origin(f.samId, source)).rejects.toMatchObject(missing);
  expect(await read()).toMatchObject({ source });
  await ok(f.sam.request("POST", `${path}/join`));
  expect((await origin(f.samId, source)).revision).not.toBe(before.revision);
  for (const permission of ["channel.post", "work_session.*"]) {
    const id = randomUUID();
    await f.su.query(
      "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
      [id, f.orgA, f.samId, permission],
    );
    try {
      await expect(origin(f.samId, source)).rejects.toMatchObject(missing);
      if (permission === "channel.post") expect(await read()).toMatchObject({ source });
      else await expect(read()).rejects.toMatchObject(missing);
    } finally {
      await f.su.query("delete from app.permission_rules where id=$1", [id]);
    }
  }
});

it("rejects archived, private, board, direct, unrelated and foreign sources identically", async () => {
  const f = fixture();
  const { source } = await channel(f.victor, { visibility: "private" });
  const other = await channel(f.eve);
  expect(await origin(f.eveId, other.source)).toMatchObject({ source: other.source });
  expect(await origin(f.victorId, source)).toMatchObject({ source });
  await expect(origin(f.eveId, source)).rejects.toMatchObject(missing);
  await expect(origin(f.victorId, other.source)).rejects.toMatchObject(missing);
  await expect(origin(f.samId, source, { kind: "read" })).rejects.toMatchObject(missing);
  await expect(origin(null, source)).rejects.toMatchObject(missing);
  await expect(origin(f.samId, { ...source, conversationId: f.dm })).rejects.toMatchObject(missing);
  await expect(origin(f.victorId, { ...source, conversationId: randomUUID() })).rejects.toMatchObject(
    missing,
  );
  await expect(origin(f.victorId, { ...source, kind: "ai_chat" })).rejects.toMatchObject(missing);
  const board = await channel(f.victor, { layout: "board" });
  await expect(origin(f.victorId, board.source)).rejects.toMatchObject(missing);
  await ok(f.victor.request("POST", `/api/v1/channels/${source.conversationId}/archive`));
  await expect(origin(f.victorId, source)).rejects.toMatchObject(missing);
  await expect(origin(f.victorId, source, { kind: "read" })).rejects.toMatchObject(missing);
});

it("accepts only stable source IDs and refuses forged kinds and extra authority", async () => {
  const { source } = await channel(fixture().victor);
  const threadRootId = randomUUID();
  for (const input of [source, { ...source, kind: "ai_chat" }, { ...source, kind: "thread", threadRootId }]) {
    expect(WorkLaunchSource.parse(input)).toEqual(input);
    expect(WorkLaunchSource.safeParse({ ...input, userId: randomUUID() }).success).toBe(false);
  }
  for (const input of [
    { ...source, threadRootId },
    { ...source, kind: "thread" },
    { ...source, kind: "dm" },
    { ...source, conversationId: "room-name" },
  ]) {
    expect(WorkLaunchSource.safeParse(input).success).toBe(false);
    await expect(origin(fixture().victorId, input as WorkLaunchSource)).rejects.toMatchObject(missing);
  }
});
