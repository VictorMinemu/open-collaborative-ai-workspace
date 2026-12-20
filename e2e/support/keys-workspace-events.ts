import { ServerFrame } from "../../packages/contracts/src/realtime";

/** Keep counts only. No frame or tool argument becomes an assertion value. */
export function workspaceFrameCounts(session: string, markers: readonly string[]) {
  const counts = { subscriptions: 0, revoked: 0, events: 0, afterLoss: 0, leaked: false };
  const topic = `ws:${session}`;
  function read(payload: string | Buffer) {
    if (typeof payload !== "string") return;
    const parsed = ServerFrame.safeParse(JSON.parse(payload));
    if (!parsed.success) return;
    const frame = parsed.data;
    if (!("topic" in frame) || frame.topic !== topic) return;
    if (markers.some((marker) => payload.includes(marker))) counts.leaked = true;
    if (frame.op === "subscribed") counts.subscriptions++;
    if (frame.op === "revoked") counts.revoked++;
    if (frame.op === "ev") counts.events++;
    if (counts.revoked && (frame.op === "ev" || frame.op === "eph")) counts.afterLoss++;
  }
  return { read, counts };
}
