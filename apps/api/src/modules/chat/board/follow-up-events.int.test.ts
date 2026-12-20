import { expect, it } from "vitest";
import { useBackground } from "../../../testing-background";
import { ok, type Res } from "../../../testing-sandbox";
import { boardWake } from "./service";

const f = useBackground();
it("publishes durable card IDs on creation, edits, moves and category changes, excluding deletes and aborted transactions", async () => {
  const { s, core, boardId, cardId } = f.get();
  const owner = { organizationId: s.orgA, userId: s.samId };
  const jobs = async () =>
    (
      await s.su.query("select data from pgboss.job where name='background.source' and data->>'kind'='board'")
    ).rows.map((x) => x.data);
  const job = { organizationId: s.orgA, kind: "board", messageId: cardId };
  expect(await jobs()).toEqual([job]);
  await expect(
    core.db.withTenant(owner, async (tx) => {
      await boardWake(tx, core, job);
      throw new Error("roll back");
    }),
  ).rejects.toThrow("roll back");
  expect(await jobs()).toEqual([job]);
  const path = `/api/v1/boards/${boardId}/cards/${cardId}`;
  const columnId = (
    await s.su.query(
      "select id from app.board_columns where conversation_id=$1 and category='done' limit 1",
      [boardId],
    )
  ).rows[0]?.id;
  expect(columnId).toBeTruthy();
  await ok(s.sam.request("PATCH", path, { title: "New title", expectedVersion: 1 }) as Promise<Res>);
  await ok(
    s.sam.request("PATCH", path, {
      move: { columnId, afterCardId: null },
      expectedVersion: 2,
    }) as Promise<Res>,
  );
  expect((await s.sam.request("PATCH", path, { title: "Stale", expectedVersion: 1 })).status).toBe(409);
  await ok(
    s.victor.request("PATCH", `/api/v1/boards/${boardId}/columns/${columnId}`, {
      category: "started",
    }) as Promise<Res>,
  );
  const row = (await s.su.query("select version from app.board_cards where message_id=$1", [cardId])).rows[0];
  expect(row.version).toBe(4);
  await ok(s.sam.request("DELETE", `/api/v1/messages/${cardId}`) as Promise<Res>);
  expect(await jobs()).toEqual([job, job, job, job]);
});
