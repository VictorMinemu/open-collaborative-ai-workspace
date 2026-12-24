import { randomUUID } from "node:crypto";
import type { NoticeRecovery } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { openRecovery, recoveryGuidance, recoveryHref, recoveryLabel } from "./notice-recovery";

const serverId = randomUUID(),
  agentId = randomUUID(),
  automationId = randomUUID();
const item: NoticeRecovery = {
  target: { kind: "scheduled", agentId, automationId },
  work: "Weekly dates",
  cause: "connection_lost",
  integration: "Accounts mail",
  action: { kind: "reconnect", serverId },
};
it("retains the exact remedy for a model refused on either configured surface", () => {
  const refusal: NoticeRecovery = {
    work: "Weekly dates",
    integration: null,
    target: item.target,
    action: { kind: "choose_model" },
    cause: "model_not_allowed",
  };
  expect(recoveryGuidance(refusal)).toContain("Choose an allowed model in Tools → Jobs before the next run.");
  expect(recoveryGuidance({ ...refusal, target: { kind: "automation", automationId } })).toContain(
    "Choose an allowed model in Automations before the next run.",
  );
});
it("accepts only a closed destination and never an unverified account address", () => {
  expect(recoveryHref(item)).toBe(`/settings/connections?connector=${serverId}`);
  expect(recoveryLabel(item)).toBe("Reconnect Accounts mail");
  expect(recoveryHref({ ...item, action: { kind: "manage_connection", serverId } })).toBe(
    `/settings/mcp-servers?tab=servers&server=${serverId}`,
  );
  expect(
    recoveryHref({ ...item, action: { kind: "reconnect", serverId: "https://example.test" } }),
  ).toBeNull();
  expect(recoveryHref({ ...item, href: "https://example.test" })).toBeNull();
  expect(recoveryHref({ ...item, action: { kind: "resume" } })).toBe(
    `/agent/${agentId}/scheduled?edit=${automationId}`,
  );
  expect(recoveryLabel({ ...item, action: { kind: "history" }, cause: "outcome_unknown" })).toBe(
    "Check run history",
  );
});
it("refreshes on activation, discards denials, and refuses a replaced destination or viewer", async () => {
  const go = vi.fn(),
    hide = vi.fn(),
    read = vi.fn(async () => item);
  let viewer = "owner";
  const activate = () => openRecovery({ shown: item, read, go, hide, current: () => viewer === "owner" });
  await activate();
  expect(go).toHaveBeenCalledWith(recoveryHref(item));
  read.mockRejectedValueOnce(new Error("PROVIDER_CANARY"));
  await activate();
  read.mockResolvedValueOnce({ ...item, action: { kind: "resume" } });
  await activate();
  expect(hide).toHaveBeenCalledTimes(2);
  const pending = activate();
  viewer = "peer";
  await pending;
  expect(go).toHaveBeenCalledTimes(1);
});
