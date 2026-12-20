import { expect, test } from "@playwright/test";
import { createChannel } from "../support/actors";
import { postAs } from "../support/chat";
import { chmuFixtures } from "../support/chmu-fixtures";

test("a synthetic reader sees the control while an outsider cannot", async () => {
  const f = await chmuFixtures();
  try {
    const id = await createChannel(f.owner, `private-${Date.now()}`, "private");
    expect(
      (await f.owner.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: f.peerId } })).ok(),
    ).toBe(true);
    const source = await postAs(f.owner, id, f.marks.earlier);
    const reply = await postAs(f.peer, id, f.marks.quote, { quotedMessageId: source.id });
    const preview = "/api/v1/messages/" + source.id + "/quote-preview";
    expect(reply.body === f.marks.quote).toBe(true);
    expect((await (await f.peer.get(preview)).text()).includes(f.marks.earlier)).toBe(true);
    expect((await f.revoked.get(preview)).status()).toBe(404);
    const route = `/api/v1/conversations/${id}/messages`;
    const page = await (await f.peer.get(route)).text();
    expect(page.includes(f.marks.earlier) && page.includes(f.marks.quote)).toBe(true);
    expect((await f.revoked.get(route)).status()).toBe(404);
  } finally {
    await f.close();
  }
});
