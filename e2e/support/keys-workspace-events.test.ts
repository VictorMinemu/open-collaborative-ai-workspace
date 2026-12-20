import { expect, it } from "vitest";
import { ServerFrame } from "../../packages/contracts/src/realtime";
import { workspaceFrameCounts } from "./keys-workspace-events";

it("counts real durable Work Zone events and their revocation without retaining frames", () => {
  const observer = workspaceFrameCounts("local", ["synthetic-only"]);
  const topic = "ws:local";
  const send = (frame: unknown) => observer.read(JSON.stringify(ServerFrame.parse(frame)));
  const event = { op: "ev", topic, seq: 1, type: "work_session.updated", data: {} };
  send({ op: "subscribed", topic, lastSeq: 0 });
  send({ ...event, topic: "ws:elsewhere", data: { hidden: "synthetic-only" } });
  send(event);
  send({ op: "revoked", topic, reason: "forbidden", cause: "role" });
  expect(observer.counts).toEqual({ subscriptions: 1, events: 1, revoked: 1, afterLoss: 0, leaked: false });
  send({ ...event, seq: 2, data: { hidden: "synthetic-only" } });
  expect(observer.counts).toEqual({ subscriptions: 1, events: 2, revoked: 1, afterLoss: 1, leaked: true });
  expect(JSON.stringify(observer)).not.toContain("synthetic-only");
});

it("detects restricted markers in ephemeral session events and ignores other topic traffic", () => {
  const observer = workspaceFrameCounts("local", ["synthetic-only"]);
  const frame = { op: "eph", topic: "ws:local", type: "typing", data: { text: "synthetic-only" } };
  observer.read(JSON.stringify({ ...frame, topic: "user:local" }));
  expect(observer.counts.leaked).toBe(false);
  observer.read(JSON.stringify(ServerFrame.parse(frame)));
  expect(observer.counts.leaked).toBe(true);
  expect(observer.counts.events).toBe(0);
});
