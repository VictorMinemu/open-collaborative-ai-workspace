import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { Assignment, transferBody } from "./assignment";
import { thread } from "./fixtures";

it("offers only server actions and binds confirmations to a unique command and current revision", () => {
  const html = render(<Assignment thread={thread} refresh={() => {}} />);
  expect(html).toContain("Assign");
  expect(html).not.toMatch(/Release to bot|Take over|Claim|Transfer/);
  const a = transferBody(thread, "assign", thread.targets[0]?.id);
  expect(a).toMatchObject({ expectedRevision: thread.revision, userId: thread.targets[0]?.id });
  expect(a?.commandId).not.toBe(transferBody(thread, "assign", thread.targets[0]?.id)?.commandId);
  expect(transferBody(thread, "release")).toBeNull();
  expect(transferBody(thread, "assign", thread.linkId)).toBeNull();
  expect(transferBody(thread, "claim")).toBeNull();
});

it("uses clear nouns in the confirmation action for each change of ownership", async () => {
  const { confirmLabel } = await import("./assignment");
  expect(confirmLabel).toEqual({
    claim: "Confirm claim",
    assign: "Confirm assignment",
    takeover: "Confirm takeover",
    transfer: "Confirm transfer",
    release: "Confirm release",
  });
});

it("removes destination choices after authority changes while a confirmation is open", async () => {
  const { currentConfirmation } = await import("./assignment");
  const chosen = { action: "assign" as const, revision: thread.revision };
  expect(currentConfirmation(thread, chosen)).toBe(true);
  expect(currentConfirmation({ ...thread, revision: thread.revision + 1 }, chosen)).toBe(false);
  expect(currentConfirmation({ ...thread, canAssign: false }, chosen)).toBe(false);
  expect(currentConfirmation({ ...thread, targets: [] }, chosen)).toBe(false);
});
