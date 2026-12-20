import { SharedFile, TransferChoices, TransferResult, TransferReview } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ownDelegationBot } from "../../testing-delegation";
import {
  incomingApi,
  makeNote,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { inviteText, sourceOf, transferApi } from "../../testing-transfers";

const get = sharingFixture();
it("sends a pointer to an independently eligible person and drops the pointer everywhere on revocation", async () => {
  const f = get(),
    team = await sharingTeam(f);
  await team.add(f.samId);
  const note = await makeNote(f.victor, "Safety note.md", "", "Review the schedule.");
  const grant = await sendShare(f.victor, shareFile(note, team.subject));
  const { ref } = SharedFile.parse((await ok(f.sam.request("GET", incomingApi))).items[0]);
  const { dmId } = await ownDelegationBot(f, f.sam);
  const route = `/api/v1/conversations/${dmId}/messages`;
  const post = (sharedRef: unknown) =>
    f.sam.request("POST", route, { body: "Please check the approved note.", sharedRef });
  expect((await post({ ...ref, itemId: note.id })).status).toBe(404);
  const sent = await ok(post(ref));
  const view = async () =>
    (await ok(f.sam.request("GET", route))).messages.find((m: { id: string }) => m.id === sent.id);
  expect(await view()).toMatchObject({ sharedRef: ref });
  const event = await f.su.query("select payload from app.stream_events where payload->'message'->>'id'=$1", [
    sent.id,
  ]);
  expect(event.rows.length).toBeGreaterThan(0);
  const payload = JSON.stringify(event.rows);
  for (const sensitive of [note.id, note.name, ref.itemId, "Review the schedule."])
    expect(payload).not.toContain(sensitive);
  expect((await f.su.query("select from app.attachments where message_id=$1", [sent.id])).rowCount).toBe(0);
  const source = sourceOf(dmId);
  const choices = async () =>
    TransferChoices.parse(await ok(f.sam.request("POST", `${transferApi}/choices`, { source })));
  const first = (await choices()).references[0];
  if (!first) throw new Error("Missing independently visible reference");
  const references = [{ id: first.id, revision: first.revision }];
  const draft = {
    source,
    destination: { kind: "invite", userId: f.alexId },
    text: inviteText,
    excerpts: [],
    references,
  };
  const preview = async () =>
    TransferReview.parse(await ok(f.sam.request("POST", `${transferApi}/preview`, draft)));
  const reviewed = await preview();
  expect(reviewed.references).toEqual([first]);
  const confirm = (receipt: TransferReview["receipt"]) =>
    f.sam.request("POST", `${transferApi}/confirm`, {
      ...draft,
      receiptId: receipt.receiptId,
      commitment: receipt.commitment,
    });
  const result = TransferResult.parse(await ok(confirm(reviewed.receipt)));
  const delivered = await f.su.query<{ message_id: string }>(
    "select message_id from app.transfer_origins where conversation_id=$1",
    [result.conversationId],
  );
  const link = async () => ok(f.alex.request("GET", `${transferApi}/links/${delivered.rows[0]?.message_id}`));
  expect(await link()).toMatchObject({ shared: [ref], links: [] });
  const pending = await preview();
  await team.remove(f.alexId);
  expect((await confirm(pending.receipt)).status).toBe(409);
  expect((await preview()).references).toEqual([]);
  expect(await link()).toEqual({ links: [] });
  await ok(f.victor.request("POST", `${shareApi}/revoke`, grant));
  expect((await choices()).references).toEqual([]);
  expect((await view())?.sharedRef).toBeUndefined();
  expect((await post(ref)).status).toBe(404);
}, 120000);
