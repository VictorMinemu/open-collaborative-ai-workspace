import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { inboxRefreshFor } from "./inbox-queries";

/**
 * Which `user:` frames refresh the viewer's inbox (07.24 D-04): every surface showing it (each agent chat row, the
 * team-bot DM rows, the Agent nav, the Approvals entry) listens on the same stream, and the client hands all of them
 * one frame object, so one frame refreshes the inbox once, not once per row.
 */
const qc = new QueryClient();
const frame = (type: string, data: unknown): TopicFrame =>
  ({ op: "ev", topic: "user:u", seq: 1, type, data }) as unknown as TopicFrame;
const ID = "7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e601";

describe("inboxRefreshFor", () => {
  it("refreshes on an approval request or a question update, once per frame", () => {
    const approval = frame("approval_request.updated", { id: ID, status: "approved" });
    expect(inboxRefreshFor(qc, approval)).toBe(true);
    expect(inboxRefreshFor(qc, approval)).toBe(false);
    const question = frame("question.updated", { questionId: ID, state: "answered" });
    expect(inboxRefreshFor(qc, question)).toBe(true);
    expect(inboxRefreshFor(qc, question)).toBe(false);
  });

  it("refreshes again on the next frame with the same content", () => {
    expect(inboxRefreshFor(qc, frame("approval_request.updated", { id: ID, status: "denied" }))).toBe(true);
    expect(inboxRefreshFor(qc, frame("approval_request.updated", { id: ID, status: "denied" }))).toBe(true);
  });

  it("ignores other events and frames that do not parse", () => {
    expect(inboxRefreshFor(qc, frame("message.created", { seq: 1 }))).toBe(false);
    expect(inboxRefreshFor(qc, frame("approval_request.updated", { id: "nope" }))).toBe(false);
    expect(inboxRefreshFor(qc, frame("question.updated", { questionId: ID, state: "answered", x: 1 }))).toBe(
      false,
    );
    expect(inboxRefreshFor(qc, { op: "presence" } as unknown as TopicFrame)).toBe(false);
  });
});
