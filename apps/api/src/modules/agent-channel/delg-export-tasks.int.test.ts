import { expect, it } from "vitest";
import { exportPersona, withExportOwner } from "../../testing-exports";
import { sharingFixture } from "../../testing-sharing";
import { startTaskFor } from "../../testing-tasks";
import { createConversationAccess } from "../chat";
import { ownedTaskExport } from "./export-owned";

const get = sharingFixture();
it("retains the private asker's exact task state without capturing a private goal, prompt, progress or IDs", async () => {
  const f = get(),
    { agentId, dmId } = await exportPersona(f);
  const goal = "Count the cartons using private background information.";
  const { taskId } = await startTaskFor(f, { who: f.sam, conversationId: dmId, agentId, handle: null, goal });
  const lookup = (user: string | null = f.samId) =>
    withExportOwner(
      f,
      (tx) => ownedTaskExport(tx, createConversationAccess(f.stack.built.core), taskId),
      user,
    );
  const active = await lookup();
  expect(active).toMatchObject({ sourceKind: "task", sourceId: taskId });
  const record = active?.entries[0]?.location;
  if (record?.kind !== "inline") throw new Error("Missing portable task");
  const body = Buffer.from(record.content).toString();
  expect(JSON.parse(body)).toMatchObject({ type: "task", state: "running" });
  for (const marker of [taskId, agentId, dmId, f.samId, goal]) expect(body).not.toContain(marker);
  for (const user of [f.alexId, f.victorId, null]) expect(await lookup(user)).toBeNull();
  await f.su.query(
    "update app.bot_tasks set progress='Private status',updated_at=clock_timestamp() where id=$1",
    [taskId],
  );
  expect((await lookup())?.revisionDigest).not.toBe(active?.revisionDigest);
  await f.su.query("update app.conversations set archived_at=now() where id=$1", [dmId]);
  expect(await lookup()).toBeNull();
});
