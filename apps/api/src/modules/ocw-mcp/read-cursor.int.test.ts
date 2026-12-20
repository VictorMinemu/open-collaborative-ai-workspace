import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";
import type { McpAuthority } from "./index";

const setup = workspaceFixture();
it("authenticates keysets against the member, grant revision, scope set, original target and page size", async () => {
  const { f, dispatch, id, post, client, link } = await setup();
  const first = await post("One"),
    second = await post("Two");
  const query = { conversationId: id, limit: 1 };
  const page = await dispatch("read", query, client());
  expect(page).toMatchObject({
    status: "ok",
    name: "read",
    result: { items: [{ messageId: second, body: "Two" }], cursor: expect.any(String) },
  });
  if (page.status !== "ok" || page.name !== "read" || !page.result.cursor) throw Error("No cursor");
  const next = { ...query, cursor: page.result.cursor };
  expect(await dispatch("read", next, client())).toMatchObject({
    status: "ok",
    result: { items: [{ messageId: first }], cursor: null },
  });
  for (const auth of [
    client(undefined, f.victorId),
    client(undefined, undefined, ["chat:read"]),
    client(undefined, undefined, undefined, { ...link, revision: 2 }),
    client([
      { kind: "conversation", id },
      { kind: "conversation", id: randomUUID() },
    ]),
  ]) {
    expect(await dispatch("read", next, auth)).toEqual({ status: "denied" });
  }
  for (const changed of [{ limit: 2 }, { cursor: `${next.cursor}Z` }, { conversationId: f.dm }])
    expect(await dispatch("read", { ...next, ...changed }, client())).toEqual({ status: "denied" });
});
it.each(["edit", "delete", "lose"])(
  "drops the complete page when a concurrent %s changes visibility at the release boundary",
  async (change) => {
    const { dispatch, id, post, deviceAuth, f } = await setup();
    const message = await post("A short fixture");
    let visits = 0;
    const auth: McpAuthority = {
      ...deviceAuth,
      async resolve(tx) {
        if (++visits === 2) {
          if (change === "lose")
            await f.su.query(
              "delete from app.conversation_members where conversation_id=$1 and member_id=$2",
              [id, f.samId],
            );
          else if (change === "edit")
            await f.su.query("update app.messages set body='Changed',edited_at=now() where id=$1", [message]);
          else await f.su.query("update app.messages set body='',deleted_at=now() where id=$1", [message]);
        }
        return deviceAuth.resolve(tx);
      },
    };
    expect(await dispatch("read", { conversationId: id }, auth)).toEqual({ status: "denied" });
    expect(visits).toBeGreaterThanOrEqual(2);
  },
);
