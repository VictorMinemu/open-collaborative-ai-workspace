import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { projectChat, reviewMeeting } from "../../testing-meeting-review";
import { startMeetingWorld } from "../../testing-meetings";

it("serializes a lost callback as one human post, preserving a copy without mentions, automation or attendee grants", async () => {
  const w = await startMeetingWorld();
  try {
    const channel = await projectChat(w);
    const draft = await (await reviewMeeting(w)).commit();
    const base = "/drafts/" + draft.id;
    const preview = await ok(
      w.invoke("POST", base + "/preview", {
        channelId: channel.id,
        revision: 1,
        fields: ["summary", "decisions"],
      }),
    );
    const publish = () =>
      ok(w.invoke("POST", base + "/publish", { actionHash: preview.actionHash, fields: preview.fields }));
    const [first, second] = await Promise.all([publish(), publish()]);
    expect(second.messageId).toBe(first.messageId);
    const { rows } = await w.su.query(
      "select id,author_id,author_kind,body,mentions from app.messages where conversation_id=$1",
      [channel.id],
    );
    expect(rows).toEqual([
      { id: first.messageId, author_id: w.samId, author_kind: "user", body: preview.body, mentions: [] },
    ]);
    expect((await w.alex.request("GET", `/api/v1/conversations/${channel.id}/messages`)).status).toBe(404);
    expect(
      (await w.su.query("select count(*) from app.agent_turns where conversation_id=$1", [channel.id]))
        .rows[0].count,
    ).toBe("0");
    expect((await w.invoke("DELETE", base + "?revision=1")).status).toBe(204);
    expect(
      (await w.su.query("select body from app.messages where id=$1", [first.messageId])).rows[0].body,
    ).toBe(preview.body);
  } finally {
    await w.stop();
  }
}, 240000);
