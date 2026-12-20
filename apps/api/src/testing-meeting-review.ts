import { randomUUID } from "node:crypto";
import { MeetingDraft, MeetingReview } from "@ocw/contracts";
import { ok } from "./testing-connectors";
import type { MeetingWorld } from "./testing-meetings";
import { createTeamProject } from "./testing-workzone";

export async function reviewMeeting(w: MeetingWorld) {
  const req = await w.recordingRequest();
  const reply = await ok(w.invoke("POST", "/minutes", req));
  const review = MeetingReview.parse(reply);
  const document = {
    ...review.document,
    summary: [{ text: "Reviewed @channel and @Alex. Confirm the plan.", citations: ["r1"] }],
  };
  const save = { proof: review.proof, document, confirm: true };
  const commit = async () => MeetingDraft.parse(await ok(w.invoke("POST", "/drafts", save), 201));
  return { review, save, commit };
}
export async function projectChat(w: MeetingWorld) {
  const slug = "review-" + randomUUID().slice(0, 8);
  const { unitId } = await createTeamProject(w.stack, w.victor, {
    name: slug,
    members: [{ userId: w.victorId, role: "lead" }, { userId: w.samId }],
  });
  const channel = await ok(
    w.victor.request("POST", "/api/v1/channels", { name: slug, visibility: "private", unitId }),
  );
  const id = String(channel.id);
  const add = (user: string) =>
    ok(w.victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: user }));
  const remove = (user: string) =>
    ok(w.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${user}`));
  await add(w.samId);
  return { id, slug, add, remove };
}
