import { randomUUID } from "node:crypto";
import { AutomationRunReason, BackgroundFailureCause, NoticeRecovery } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { classifyFailure, failureAction } from "./failure-action";
import { reasonSentence } from "./targets";

const aid = randomUUID(),
  serverId = randomUUID();
const target = { kind: "automation", automationId: aid } as const;
const canary = "Bearer test-canary-MUST-NEVER-APPEAR";

describe("closed recovery actions", () => {
  it("requires a checked connection and management permission for a shared account", () => {
    expect(
      failureAction("connection_lost", { target, connection: { kind: "member", serverId } })?.action,
    ).toEqual({ kind: "reconnect", serverId });
    expect(
      failureAction("managed_connection_lost", { target, connection: { kind: "manager", serverId } })?.action,
    ).toEqual({ kind: "manage_connection", serverId });
    expect(
      failureAction("managed_connection_lost", { target, connection: { kind: "member", serverId } }),
    ).toBeNull();
    expect(failureAction("connection_lost", { target })).toBeNull();
  });
  it("keeps the affected work and its authorized action together", () => {
    for (const [cause, kind] of [
      ["model_not_allowed", "choose_model"],
      ["budget_exhausted", "check_limit"],
      ["source_unavailable", "review_source"],
      ["timed_out", "history"],
      ["outcome_unknown", "history"],
      ["delivery_failed", "history"],
    ] as const) {
      const view = NoticeRecovery.parse(failureAction(cause, { target }));
      expect(view.action.kind).toEqual(kind);
      expect(view.target).toEqual(target);
      expect(failureAction(cause, {})).toBeNull();
      expect(NoticeRecovery.safeParse({ ...view, secret: canary }).success).toBe(false);
    }
  });
  it("treats untyped failures as unknown and never interprets provider content", () => {
    const cause = classifyFailure(`connection_lost ${serverId} ${canary}`);
    expect(cause).toBe("outcome_unknown");
    const view = failureAction(cause, { target });
    expect(view?.action.kind).toBe("history");
    expect(JSON.stringify(view)).not.toContain(canary);
    expect(JSON.stringify(view)).not.toContain(serverId);
  });
  it("uses a safe reason sentence for every persisted cause", () => {
    for (const cause of BackgroundFailureCause.options) {
      expect(AutomationRunReason.parse(cause)).toBe(cause);
      const sentence = reasonSentence(cause, { bot: "Nova", conversation: null, maxRunsPerDay: 1 });
      expect(sentence.length).toBeGreaterThan(15);
      expect(sentence).not.toContain(cause);
    }
  });
});
