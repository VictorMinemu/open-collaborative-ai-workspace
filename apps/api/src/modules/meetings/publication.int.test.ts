import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { projectChat, reviewMeeting } from "../../testing-meeting-review";
import { type MeetingWorld, meetingsPath, startMeetingWorld } from "../../testing-meetings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
it("offers only project channels and binds the audience, canonical body and revision to the human decision", async () => {
  const channel = await projectChat(w);
  const { commit } = await reviewMeeting(w);
  const draft = await commit();
  const ordinary = await ok(
    w.sam.request("POST", "/api/v1/channels", { name: "ordinary", visibility: "private" }),
  );
  const path = "/drafts/" + draft.id;
  const choices = await ok(w.invoke("GET", path + "/channels"));
  expect(choices.items.map((c: { id: string }) => c.id)).toEqual([channel.id]);
  const preview = (id = channel.id) =>
    w.invoke("POST", path + "/preview", {
      channelId: id,
      revision: draft.revision,
      fields: ["summary", "tasks"],
    });
  const confirm = (actionHash: string) =>
    w.invoke("POST", path + "/publish", { actionHash, fields: ["summary", "tasks"] });
  expect((await preview(ordinary.id)).status).toBe(404);
  const first = await ok(preview());
  expect(first).toMatchObject({
    channel: { id: channel.id, name: channel.slug },
    audience: { people: 2, agents: 0 },
  });
  expect(first.body).toContain("Reviewed @channel and @Alex");
  expect(first.body).not.toContain("Review the checklist.");
  for (const other of [w.victor, w.alex, w.eve])
    expect(
      (
        await other.request("POST", meetingsPath + path + "/publish", {
          actionHash: first.actionHash,
          fields: first.fields,
        })
      ).status,
    ).toBe(404);
  expect(
    (await w.invoke("POST", path + "/publish", { actionHash: first.actionHash, body: "Modified" })).status,
  ).toBe(400);
  expect(
    (await w.invoke("POST", path + "/publish", { actionHash: first.actionHash, fields: ["summary"] })).status,
  ).toBe(409);
  await channel.add(w.alexId);
  expect((await confirm(first.actionHash)).status).toBe(409);
  const second = await ok(preview());
  expect(second.actionHash).not.toEqual(first.actionHash);
  expect(second.audience.people).toBe(3);
  await ok(w.invoke("PATCH", path, { document: { ...draft.document, tasks: [] }, revision: 1 }));
  expect((await confirm(second.actionHash)).status).toBe(409);
  expect((await preview()).status).toBe(409);
  const { rows } = await w.su.query("select count(*) from app.messages where conversation_id=$1", [
    channel.id,
  ]);
  expect(rows[0].count).toBe("0");
});
it("rechecks access on confirmation and rejects a stale source before publication", async () => {
  const channel = await projectChat(w);
  const draft = await (await reviewMeeting(w)).commit();
  const path = "/drafts/" + draft.id;
  const input = { channelId: channel.id, revision: draft.revision, fields: ["summary"] };
  const first = await ok(w.invoke("POST", path + "/preview", input));
  await channel.remove(w.samId);
  expect(
    (await w.invoke("POST", path + "/publish", { actionHash: first.actionHash, fields: first.fields }))
      .status,
  ).toBe(404);
  await channel.add(w.samId);
  const next = await ok(w.invoke("POST", path + "/preview", input));
  await w.control({ revision: 2 });
  expect(
    (await w.invoke("POST", path + "/publish", { actionHash: next.actionHash, fields: next.fields })).status,
  ).toBe(404);
  expect(
    (await w.su.query("select count(*) from app.messages where conversation_id=$1", [channel.id])).rows[0]
      .count,
  ).toBe("0");
});
