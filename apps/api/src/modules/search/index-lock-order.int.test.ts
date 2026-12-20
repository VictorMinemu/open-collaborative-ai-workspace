import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { ok } from "../../testing-skills";
import { handleSearchDocument } from "./document-jobs";
import { handleSearchEmbed } from "./embed-jobs";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ index: true, env: { OCW_EMBEDDINGS_URL: tei.url } });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});

// A mission decision holds the conversation and then reads the root FOR SHARE.
// Observe the actual worker waiting, and use NOWAIT so a lock inversion fails
// deterministically rather than relying on the deadlock detector's victim choice.
async function whileDeciding(id: string, work: () => Promise<void>, decide: () => Promise<void>) {
  await s.su.query("begin");
  let pending: Promise<unknown> | undefined;
  try {
    const locked = await s.su.query(
      "select id from app.conversations where id=(select conversation_id from app.messages where id=$1) for update",
      [id],
    );
    expect(locked.rowCount).toBe(1);
    pending = work().then(
      () => null,
      (err: unknown) => err,
    );
    await expect
      .poll(
        async () => {
          const result = await s.su.query(
            "select exists(select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked",
          );
          return result.rows[0].blocked;
        },
        { timeout: 10000 },
      )
      .toBe(true);
    await decide();
    await s.su.query("commit");
  } catch (error) {
    await s.su.query("rollback");
    throw error;
  } finally {
    if (pending) await expect(pending).resolves.toBeNull();
  }
}

it.each(["keep", "delete"])(
  "lets a mission lock the root while its embedding waits (%s)",
  async (decision) => {
    const { core } = s.stack.built;
    const { id } = await ok(
      s.ana.request("POST", `/api/v1/conversations/${s.conv.ventas}/messages`, {
        body: "Confirm the shipment",
      }),
    );
    await whileDeciding(
      id,
      () =>
        handleSearchEmbed(core, createEmbeddingsClient(core.env), {
          organizationId: s.orgA,
          kind: "message",
          id,
          sourceVersion: 1,
        }),
      async () => {
        expect(
          (await s.su.query("select id from app.messages where id=$1 for share nowait", [id])).rowCount,
        ).toBe(1);
        if (decision === "delete")
          await s.su.query("update app.messages set deleted_at=now(), body='' where id=$1", [id]);
      },
    );
    const indexed = await s.su.query("select source_version from app.search_chunks where message_id=$1", [
      id,
    ]);
    expect(indexed.rows).toEqual(decision === "delete" ? [] : [{ source_version: 1 }]);
  },
);

it.each(["document", "embedding"])(
  "lets the board lock its message and card before a waiting %s is committed",
  async (stage) => {
    const { core } = s.stack.built;
    const id = s.ids.boardCard;
    const source = (await s.su.query("select id from app.search_documents where card_message_id=$1", [id]))
      .rows[0];
    const work =
      stage === "document"
        ? () =>
            handleSearchDocument(core, null, { organizationId: s.orgA, kind: "card", id, sourceVersion: 1 })
        : () =>
            handleSearchEmbed(core, createEmbeddingsClient(core.env), {
              organizationId: s.orgA,
              kind: "document",
              id: source.id,
              sourceVersion: 1,
            });
    await whileDeciding(id, work, async () => {
      expect(
        (await s.su.query("select id from app.messages where id=$1 for update nowait", [id])).rowCount,
      ).toBe(1);
      expect(
        (
          await s.su.query("select message_id from app.board_cards where message_id=$1 for update nowait", [
            id,
          ])
        ).rowCount,
      ).toBe(1);
    });
    expect(
      (await s.su.query("select id from app.search_documents where card_message_id=$1", [id])).rows,
    ).toEqual([source]);
  },
);
