import { randomBytes, randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProfileFields, reviewProfile } from "./signin-profile-dialog";

it("starts blank on replace, keeps configuration out of the review and distinguishes removal", async () => {
  const item = {
    id: randomUUID(),
    access: "personal" as const,
    alias: "Test account",
    origin: "https://signin.ocw.test",
    status: "available" as const,
    revision: 1,
    factorEnabled: true,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const mode = { kind: "replace" as const, item };
  const fields = renderToStaticMarkup(
    <ProfileFields mode={mode} days={3} people={[]} shared={false} setShared={() => {}} factorAvailable />,
  );
  expect(fields).toContain("two-factor");
  expect(fields).toContain('name="factorEnrollment"');
  expect(fields).not.toContain("otpauth://");
  const form = new FormData();
  form.set("username", randomUUID());
  form.set("password", randomUUID());
  await expect(reviewProfile(mode, form, false, 3)).rejects.toThrow(/two-factor/);
  form.set("factorChoice", "remove");
  const remove = await reviewProfile(mode, form, false, 3);
  expect(remove.summary).toMatch(/Remove two-factor/);
  form.set("factorChoice", "enable");
  const enrollment = randomBytes(20).toString("hex");
  form.set("factorEnrollment", enrollment);
  const change = await reviewProfile(mode, form, false, 3);
  expect(JSON.stringify(change).includes(enrollment)).toBe(false);
  expect(change.action).not.toEqual(remove.action);
});
