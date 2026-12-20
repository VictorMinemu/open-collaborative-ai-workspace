import { randomUUID } from "node:crypto";
import { type PublicFilePolicy, privateAction, publicFileChoices } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { policyChange } from "@/lib/public-file-queries";
import { maySetPublicLinks, PublicPolicyControls } from "./public-file-links";

const origin = "https://download.example.net";
const policy: PublicFilePolicy = { origin, configured: true, enabled: false, maxHours: 24, revision: 3 };
function show(value: PublicFilePolicy, busy = false) {
  return renderToStaticMarkup(
    <PublicPolicyControls value={value} busy={busy} onEnable={() => {}} onDisable={() => {}} />,
  );
}
it("keeps the lifetime input and both public actions large enough on phones and tablets", () => {
  for (const enabled of [false, true]) {
    const controls = show({ ...policy, enabled });
    const input = controls.match(/<input\b[^>]*id="public-max-hours"[^>]*>/u)?.[0];
    expect(input).toContain("max-lg:min-h-11");
    expect(input).toContain("max-md:text-base");
    const buttons = controls.match(/<button\b[^>]*>/gu) ?? [];
    expect(buttons).toHaveLength(enabled ? 2 : 1);
    for (const button of buttons) expect(button).toContain("max-lg:min-h-11");
  }
});

it("requires both direct administration and the current rule decision", () => {
  expect(maySetPublicLinks({ publicFileAdmin: true, permissions: ["rule.manage", "account.manage"] })).toBe(
    true,
  );
  expect(maySetPublicLinks(undefined)).toBe(false);
  expect(maySetPublicLinks({ permissions: ["rule.manage", "account.manage"] })).toBe(false);
  for (const missing of ["rule.manage", "account.manage"] as const)
    expect(maySetPublicLinks({ publicFileAdmin: true, permissions: [missing] })).toBe(false);
  const missing = show({ ...policy, configured: false, origin: null });
  expect(missing).toContain("A separate download site is required.");
  expect(missing).not.toContain("Enable public links");
  const ready = show(policy);
  for (const word of ["Off", "Maximum lifetime", "Enable public links", origin, "Saved"])
    expect(ready).toContain(word);
  const active = show({ ...policy, enabled: true });
  for (const word of [
    "Disable public links",
    "All existing links will stop working. Turning links on again will require new links.",
  ])
    expect(active).toContain(word);
  expect(show(policy, true)).toContain("disabled");
});
it("binds verification to the real site, audience, revision, scope and hours", async () => {
  const org = randomUUID();
  const change = await policyChange(org, policy, 7);
  expect(change.action).toEqual(
    await privateAction("public_files.policy", org, 3, publicFileChoices(origin, 7)),
  );
  for (const value of [0, 169, 1.5]) await expect(policyChange(org, policy, value)).rejects.toThrow();
  await expect(policyChange(org, { ...policy, configured: false, origin: null }, 12)).rejects.toThrow();
});
