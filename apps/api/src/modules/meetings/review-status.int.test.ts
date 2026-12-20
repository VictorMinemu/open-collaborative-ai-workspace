import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { reviewMeeting } from "../../testing-meeting-review";
import { meetingsPath, startMeetingWorld } from "../../testing-meetings";

it("returns only short-lived access metadata and removes an unsaved review on source loss", async () => {
  const w = await startMeetingWorld();
  try {
    const { review, commit } = await reviewMeeting(w);
    const path = "/review-status";
    const body = { proof: review.proof };
    const status = () => w.invoke("POST", path, body);
    expect(await ok(status())).toEqual({ expiresAt: review.expiresAt });
    for (const actor of [w.victor, w.alex, w.eve]) {
      expect((await actor.request("POST", meetingsPath + path, body)).status).toBe(404);
    }
    const draft = await commit();
    expect((await status()).status).toBe(404);
    const pending = await reviewMeeting(w);
    await w.control({ revision: 2 });
    expect((await w.invoke("POST", path, { proof: pending.review.proof })).status).toBe(404);
    expect((await w.invoke("GET", "/drafts/" + draft.id)).status).toBe(404);
  } finally {
    await w.stop();
  }
}, 240000);
