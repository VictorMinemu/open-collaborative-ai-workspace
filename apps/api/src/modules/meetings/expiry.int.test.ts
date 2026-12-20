import { expect, it } from "vitest";
import { reviewMeeting } from "../../testing-meeting-review";
import { startMeetingWorld } from "../../testing-meetings";

it("sweeps expired uploads, reviews and drafts while a read alone never extends the lifetime", async () => {
  const w = await startMeetingWorld();
  try {
    const draft = await (await reviewMeeting(w)).commit();
    const path = "/drafts/" + draft.id;
    expect((await w.invoke("GET", path)).body?.expiresAt).toBe(draft.expiresAt);
    const pending = await reviewMeeting(w);
    await w.su.query("update app.meeting_intakes set expires_at=now() where organization_id=$1", [w.orgA]);
    expect((await w.invoke("GET", path)).status).toBe(404);
    expect((await w.invoke("POST", "/drafts", pending.save)).status).toBe(404);
    await w.su.query("select app.expire_chmu(100)");
    const { rows } = await w.su.query("select count(*) from app.meeting_drafts where owner_user_id=$1", [
      w.samId,
    ]);
    expect(rows[0].count).toBe("0");
  } finally {
    await w.stop();
  }
}, 240000);
