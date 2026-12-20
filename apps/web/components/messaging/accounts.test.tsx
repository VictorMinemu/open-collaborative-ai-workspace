import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { AccountCreator, AccountStatus, RetentionForm } from "./accounts";
import { account } from "./fixtures";

it("presents keyboard choices and no default retention on a new account", () => {
  const create = render(<AccountCreator onSaved={() => {}} />);
  for (const label of ["WhatsApp Web", "Telegram", "Shared inbox", "One public bot", "Create account"])
    expect(create).toContain(label);
  const form = render(<RetentionForm account={account} refresh={() => {}} />);
  expect(form).toMatch(/<option value="" selected=""/);
  expect(form).toContain("opt-out");
  expect(form).toContain("required");
});
it("names each server state and never displays a free-form provider reason", () => {
  for (const [status, label] of [
    ["connected", "Connected"],
    ["syncing", "Catching up"],
    ["setup", "Needs setup"],
    ["attention", "Needs attention"],
  ] as const) {
    const html = render(<AccountStatus account={{ ...account, status, reason: "UNSAFE" }} />);
    expect(html).toContain(label);
    expect(html).not.toContain("UNSAFE");
  }
});
