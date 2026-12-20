import { OCW_MCP_PROTOCOL } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysBarrier } from "../../testing-keys";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { createPermissionService } from "../organization";
import { createMcpSearch, createOcwMcpModule } from "./index";

const setup = workspaceFixture();
it("sends only jointly readable text to the local ranking adapter, then checks the audience after it returns", async () => {
  const { f, core, post, id, dispatch, deviceAuth } = await setup();
  const token = "bluewater";
  const ids = [await post("Bluewater pier"), await post("Bluewater bridge")];
  await post("Bluewater outsideprivatesentinel", undefined, f.dm);
  await f.su.query(
    "insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,body) select $1,$2,500+n,'user',$3,repeat('bluewater ',20)||'outsideprivatesentinel' from generate_series(1,55) n",
    [f.orgA, f.dm, f.samId],
  );
  const barrier = keysBarrier();
  const sent: string[] = [];
  const opts = {
    memory: f.stack.built.memory,
    embeddings: null,
    reranker: {
      rank: async (_query: string, texts: readonly string[]) => {
        sent.push(...texts);
        await barrier.pause();
        return texts.map((_, index) => ({ index, score: index }));
      },
    },
  };
  const service = createOcwMcpModule(core, {
    perms: createPermissionService(core),
    handlers: { search: createMcpSearch(opts) },
  });
  const args = { query: token, kind: "message", limit: 2 };
  const pending = service.dispatch(
    deviceAuth,
    { name: "search", arguments: args },
    { protocol: OCW_MCP_PROTOCOL },
  );
  await Promise.race([
    barrier.entered,
    pending.then(() => {
      throw Error("No shortlist was ranked");
    }),
  ]);
  try {
    expect(sent).toHaveLength(2);
    expect(sent.join(" ")).not.toContain("outsideprivatesentinel");
    await f.su.query("delete from app.conversation_members where conversation_id=$1 and member_id=$2", [
      id,
      f.samId,
    ]);
  } finally {
    barrier.release();
  }
  const result = await pending;
  expect(result).toMatchObject({ status: "ok", result: { items: [], cursor: null } });
  expect(JSON.stringify(result)).not.toContain(ids[0]);
  expect(await dispatch("search", args)).toMatchObject({ status: "ok", result: { items: [], cursor: null } });
});

it("uses the adapter ordering only for the same live revision and sends no highlight markup", async () => {
  const { f, core, post, deviceAuth } = await setup();
  const first = await post("Birchbay morning");
  const second = await post("Birchbay evening");
  let sent: readonly string[] = [];
  const service = createOcwMcpModule(core, {
    perms: createPermissionService(core),
    handlers: {
      search: createMcpSearch({
        memory: f.stack.built.memory,
        embeddings: null,
        reranker: {
          async rank(_query, texts) {
            sent = texts;
            return texts.map((_, index) => ({ index, score: index }));
          },
        },
      }),
    },
  });
  const result = await service.dispatch(
    deviceAuth,
    { name: "search", arguments: { query: "birchbay", kind: "message" } },
    { protocol: OCW_MCP_PROTOCOL },
  );
  expect(sent).toEqual(["Birchbay evening", "Birchbay morning"]);
  expect(result).toMatchObject({
    status: "ok",
    result: { items: [{ messageId: first }, { messageId: second }] },
  });
});
