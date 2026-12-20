import { randomUUID } from "node:crypto";
import type { SignInProfile } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { profileKeys, submitProfile } from "@/lib/signin-profiles";
import { ProfileFields, reviewProfile } from "./signin-profile-dialog";
import { SignInProfileRow } from "./signin-profiles";

const base = {
  id: randomUUID(),
  alias: "Invoices",
  origin: "https://accounts.example:8443",
  revision: 2,
  expiresAt: new Date(Date.now() + 600000).toISOString(),
  status: "available" as const,
};
const own: SignInProfile = { ...base, access: "personal", factorEnabled: false };
afterEach(() => vi.unstubAllGlobals());
it("shows the exact audience and omits owner controls on use-only rows", () => {
  const row = (item: SignInProfile) =>
    renderToStaticMarkup(<SignInProfileRow item={item} onEdit={() => {}} />);
  const recipient = row({ ...base, access: "recipient" });
  expect(recipient).toContain("Shared with you");
  expect(recipient).toContain(base.origin);
  expect(recipient).not.toMatch(/Replace|Remove|Manage people|password|username/i);
  expect(row(own)).not.toContain("Manage people");
  expect(row({ ...own, status: "expired" })).toContain("Expired");
  expect(row({ ...base, access: "shared", recipientIds: [randomUUID()], factorEnabled: false })).toContain(
    "Manage people",
  );
});
it("defaults to private, keeps edits blank and requires an explicit audience on new shared profiles", async () => {
  const html = renderToStaticMarkup(
    <ProfileFields mode={{ kind: "create" }} days={4} people={[]} shared={false} setShared={() => {}} />,
  );
  expect(html).toContain("Personal");
  expect(html).toContain("4 days");
  expect(html).not.toContain('checked="" value="shared"');
  const edit = renderToStaticMarkup(
    <ProfileFields
      mode={{ kind: "replace", item: own }}
      days={4}
      people={[]}
      shared={false}
      setShared={() => {}}
    />,
  );
  expect(edit).not.toContain('value="Invoices"');
  expect(edit).toContain('type="password"');
  const form = new FormData();
  for (const [k, v] of Object.entries({
    alias: "Example",
    username: "test",
    password: "test",
    origin: base.origin,
    expiresAt: base.expiresAt,
  }))
    form.set(k, v);
  await expect(reviewProfile({ kind: "create" }, form, true, 4)).rejects.toThrow(/people/i);
  form.append("recipientIds", randomUUID());
  const change = await reviewProfile({ kind: "create" }, form, true, 4);
  expect(change.action.purpose).toBe("signin.create");
  expect(change.summary).toContain(base.origin);
  form.set("expiresAt", new Date(0).toISOString());
  await expect(reviewProfile({ kind: "create" }, form, true, 4)).rejects.toThrow(/expiration/i);
});
it("separates each signed-in session and never retries a failed confirmation", async () => {
  expect(profileKeys("org", "member", "first")).not.toEqual(profileKeys("org", "member", "second"));
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", send);
  await expect(
    submitProfile(
      { kind: "remove", id: base.id, input: { expectedRevision: 2 } },
      "proof",
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(send).toHaveBeenCalledOnce();
});
