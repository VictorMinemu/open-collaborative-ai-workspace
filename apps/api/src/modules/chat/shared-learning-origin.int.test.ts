import { Id, SharedFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  sendShare,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
const channel = async (name: string) =>
  Id.parse((await ok(get().sam.request("POST", "/api/v1/channels", { name, visibility: "private" }))).id);

it("does not turn shared-file context into personal feedback, even on edit", async () => {
  const f = get();
  const team = await sharingTeam(f);
  await team.add(f.samId);
  const note = await makeNote(f.victor, "Checklist.md", "", "An independently shared note.");
  await sendShare(f.victor, shareFile(note, team.subject));
  const { ref } = SharedFile.parse((await ok(f.sam.request("GET", incomingApi))).items[0]);
  const conversationId = await channel("shared-learning");
  const route = `/api/v1/conversations/${conversationId}/messages`;
  const learningInput = { kind: "typed" };
  const origin = async (id: string) =>
    (
      await f.su.query(
        "select learning_input, learning_feedback, learning_invocation_id from app.messages where id=$1",
        [id],
      )
    ).rows[0];
  const plain = await ok(f.sam.request("POST", route, { body: "I prefer lists.", learningInput }));
  expect(await origin(plain.id)).toMatchObject({ learning_input: "typed" });
  const sent = await ok(
    f.sam.request("POST", route, { body: "Check that list.", sharedRef: ref, learningInput }),
  );
  const excluded = { learning_input: "excluded", learning_feedback: null, learning_invocation_id: null };
  expect(await origin(sent.id)).toEqual(excluded);
  await ok(
    f.sam.request("PATCH", `/api/v1/messages/${sent.id}`, { body: "Check the list again.", learningInput }),
  );
  expect(await origin(sent.id)).toEqual(excluded);
}, 120000);

it("keeps a shared pointer bound to its original send key", async () => {
  const f = get();
  const team = await sharingTeam(f, "Outlines");
  await team.add(f.samId);
  for (const name of ["Outline.md", "Summary.md"]) {
    const note = await makeNote(f.victor, name, "", "A separate note.");
    await sendShare(f.victor, shareFile(note, team.subject));
  }
  const received = (await ok(f.sam.request("GET", incomingApi))).items;
  const first = SharedFile.parse(received[0]).ref;
  const other = SharedFile.parse(received[1]).ref;
  expect(first.itemId).not.toEqual(other.itemId);
  const conversationId = await channel("shared-retry");
  const post = (clientMessageId: string, sharedRef?: typeof first, body = "Please check the outline.") =>
    f.sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body,
      clientMessageId,
      sharedRef,
    });
  const key = crypto.randomUUID();
  const plainKey = crypto.randomUUID();
  const sent = await ok(post(key, first));
  expect((await ok(post(key, first))).id).toEqual(sent.id);
  expect((await post(key, other)).status).toBe(409);
  expect((await post(key)).status).toBe(409);
  expect((await post(key, first, "Different text.")).status).toBe(409);
  await ok(post(plainKey));
  expect((await post(plainKey, first)).status).toBe(409);
}, 120000);
