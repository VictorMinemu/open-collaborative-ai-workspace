import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { projectChat } from "../../testing-meeting-review";
import { startMeetingWorld } from "../../testing-meetings";
import { meetingEvidence, meetingEvidenceCurrent } from "../search";

it("uses authorized project and conversation passages with word fallback and checks versions again on delivery", async () => {
  const w = await startMeetingWorld();
  try {
    const room = await projectChat(w);
    const other = await ok(
      w.victor.request("POST", "/api/v1/channels", {
        name: "other-" + randomUUID().slice(0, 8),
        visibility: "private",
      }),
    );
    const post = (id: string, body: string) =>
      ok(w.victor.request("POST", `/api/v1/conversations/${id}/messages`, { body }));
    const reference = await post(room.id, "Design review. Verify margins on the new report.");
    await post(other.id, "Design review. Unavailable private sample.");
    const read = (viewer: typeof w.viewer, ids: string[] = []) =>
      w.core.db.withTenant(viewer, (tx) =>
        meetingEvidence(tx, w.core, {
          userId: viewer.userId,
          memory: w.stack.built.memory,
          q: "Design review",
          conversationIds: ids,
        }),
      );
    const found = await read(w.viewer);
    expect(found.map((hit) => hit.messageId)).toEqual([reference.id]);
    expect(found[0]!.text).toContain("margins");
    expect(found[0]).toMatchObject({ conversationKind: "channel", threadRootId: null });
    expect(JSON.stringify(found)).not.toContain("Unavailable");
    const check = () =>
      w.core.db.withTenant(w.viewer, (tx) => meetingEvidenceCurrent(tx, w.core, w.viewer.userId, found));
    expect(await check()).toBe(true);
    expect(await read({ organizationId: w.orgB, userId: w.eveId })).toEqual([]);
    await expect(read(w.viewer, [other.id])).rejects.toThrow();
    await ok(
      w.victor.request("PATCH", "/api/v1/messages/" + reference.id, {
        body: "Design review. Confirm delivery.",
      }),
    );
    expect(await check()).toBe(false);
    const revised = await read(w.viewer, [room.id]);
    expect(revised[0]!.version).toBeGreaterThan(found[0]!.version);
    await room.remove(w.samId);
    expect(
      await w.core.db.withTenant(w.viewer, (tx) => meetingEvidenceCurrent(tx, w.core, w.samId, revised)),
    ).toBe(false);
    expect(await read(w.viewer)).toEqual([]);
  } finally {
    await w.stop();
  }
}, 240000);
