import { randomUUID } from "node:crypto";
import { type Browser, expect, type Page } from "@playwright/test";
import { openPrivateClient } from "../../scripts/keys-issuer.mjs";
import { ADMIN } from "../tests/env";
import { type Actor, BASE_URL, openAs, SAM } from "./actors";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { confirmChange } from "./owner-actions";
import { asSuperuser } from "./superuser";

// Invitations and account establishment go through the actual HTTPS origin, so
// secure session cookies are never copied to the harness's direct health URL.
async function invite(browser: Browser, admin: Page, user: Actor) {
  const find = () =>
    admin.evaluate(async (email) => {
      const { members } = (await (await fetch("/api/v1/members")).json()) as {
        members: Array<{ userId: string; email: string | null }>;
      };
      return members.find((m) => m.email === email)?.userId;
    }, user.email);
  const existing = await find();
  if (existing) return existing;
  const id = await admin.evaluate(async (email) => {
    const result = await fetch("/api/v1/invitations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, role: "standard" }),
    });
    if (!result.ok) throw Error("Invitation refused");
    return ((await result.json()) as { id: string }).id;
  }, user.email);
  const guest = await browser.newPage({ acceptDownloads: false, serviceWorkers: "block" });
  try {
    await guest.goto(`${BASE_URL}/login`);
    expect(
      await guest.evaluate(
        async ({ id, name, password }) =>
          (
            await fetch(`/api/v1/invitations/${id}/accept`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name, password }),
            })
          ).ok,
        { id, name: user.name, password: user.password },
      ),
    ).toBe(true);
  } finally {
    await guest.close();
  }
  const userId = await find();
  if (!userId) throw Error("Member missing");
  return userId;
}

async function secondOrganization(browser: Browser, admin: Page, grant: string) {
  const org = randomUUID();
  const user = { name: "Robin Elsewhere", email: `robin-${org}@ocw.test`, password: randomUUID() };
  const member = await invite(browser, admin, user);
  // This isolated instance supports a single setup. Use the same synthetic
  // organization fixture as the skill review tests before signing in there.
  await asSuperuser("insert into auth.organization (id, name, slug) values ($1, 'Elsewhere', $2)", [
    org,
    `elsewhere-${org}`,
  ]);
  await asSuperuser("delete from auth.member where user_id=$1", [member]);
  await asSuperuser("delete from app.org_members where user_id=$1", [member]);
  await asSuperuser("insert into auth.member (organization_id,user_id,role) values ($1,$2,'member')", [
    org,
    member,
  ]);
  await asSuperuser(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,$3,'standard')",
    [org, member, user.name],
  );
  await asSuperuser("delete from auth.session where user_id=$1", [member]);
  const page = await browser.newPage({ acceptDownloads: false, serviceWorkers: "block" });
  try {
    await page.goto(`${BASE_URL}/login`);
    const other = await page.evaluate(
      async ({ user, grant, org }) => {
        const signed = await fetch("/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: user.email, password: user.password }),
        });
        if (!signed.ok) return false;
        const me = await (await fetch("/api/v1/me")).json();
        const path = "/api/v1/me/external-mcp";
        const view = await (await fetch(path)).json();
        if (
          me.organization.id !== org ||
          view.status !== "configured" ||
          view.clients.length ||
          view.grants.length
        )
          return false;
        return (await fetch(`${path}/grants/${grant}`, { method: "DELETE" })).status === 404;
      },
      { user, org, grant },
    );
    expect(other).toBe(true);
  } finally {
    await page.close();
  }
}

export async function exerciseExternalConsent(browser: Browser, project: string) {
  const issuer = await openPrivateClient(browser);
  const admin = await openAs(browser, ADMIN, project);
  try {
    const samId = await invite(browser, admin.page, SAM);
    const member = await openAs(browser, SAM, project);
    try {
      const recipient = new URL(member.page.url()).pathname.split("/chat/")[1]?.split("/")[0];
      if (!recipient) throw Error("No conversation for the negative write control");
      const settings = admin.page.getByRole("region", { name: "Local client · Off", exact: true });
      const enabled = admin.page.getByRole("region", { name: "Local client · Enabled", exact: true });
      const access = member.page.getByRole("region", { name: "Connected Tandem clients" });
      const connect = access.getByRole("button", { name: "Connect a client" });
      const revoke = access.getByRole("button", { name: "Revoke access" });
      const scope = "Identify the acting member";
      await member.page.goto(`${BASE_URL}/settings/security`);
      await expect(access).toContainText("An administrator must enable");
      await admin.page.goto(`${BASE_URL}/settings/mcp-servers`);
      await settings.getByRole("checkbox", { name: scope }).check();
      await settings.getByRole("button", { name: "Enable access" }).click();
      await confirmChange(admin.page, ADMIN.password);
      await expect(enabled).toBeVisible();
      await expect(
        admin.page.getByRole("region", { name: "Other local client · Off", exact: true }),
      ).toBeVisible();
      const consent = async (page: Page, capture: boolean) => {
        const panel = page.getByRole("region", { name: "Connected Tandem clients" });
        const start = panel.getByRole("button", { name: "Connect a client" });
        await page.goto(`${BASE_URL}/settings/security`);
        await expect(start).toHaveCount(1);
        await start.click();
        await issuer.link(page);
        const section = panel
          .locator("section")
          .filter({ has: page.getByRole("heading", { name: "Choose access for Local client" }) });
        const identity = section.getByRole("checkbox", { name: scope });
        await expect(identity).not.toBeChecked();
        await expect(section.getByRole("checkbox")).toHaveCount(1);
        await identity.check();
        await section.getByLabel("Access duration").selectOption("1");
        if (capture) await evidencePair(section, "external-consent", project);
        await section.getByRole("button", { name: "Review access" }).click();
        await confirmChange(page, SAM.password);
        await expect(panel.getByRole("button", { name: "Revoke access" })).toBeVisible();
        const grant = await page.evaluate(async () => {
          const response = await fetch("/api/v1/me/external-mcp");
          const { grants } = (await response.json()) as { grants: { id: string; issuedAt: string }[] };
          return grants.length === 1 ? grants[0] : undefined;
        });
        if (!grant) throw Error("Expected exactly one live grant");
        // iat is integral seconds. The server intentionally refuses an
        // authorization which shares a second with the consent cutoff.
        await page.waitForFunction(
          (after) => Date.now() >= after,
          (Math.floor(Date.parse(grant.issuedAt) / 1000) + 1) * 1000 + 10,
        );
        return grant.id;
      };
      const id = await consent(member.page, true);
      await secondOrganization(browser, admin.page, id);
      const first = await issuer.issue();
      await first.checkMember(samId, recipient);
      await first.revoke();
      expect(await first.refused()).toBe(true);
      const old = await issuer.issue();
      await old.checkMember(samId, recipient);
      await revoke.click();
      await expect(connect).toBeVisible();
      const revoked = access
        .locator("section")
        .filter({ has: member.page.getByRole("heading", { name: "Local client", exact: true }) });
      await expect(revoked.getByRole("status")).toContainText("Access revoked.");
      await expect(revoke).toHaveCount(0);
      await expect(connect).toBeFocused();
      await expect(connect).toHaveAccessibleDescription(/Access revoked/);
      await evidencePair(revoked, "external-revoked", project);
      expect(await old.refused()).toBe(true);
      await issuer.restart();
      expect(await old.refused()).toBe(true);
      // Prove the new grant is usable after an actual fresh sign-in to both services.
      // Keep the first member session open to check the final withdrawal there, too.
      const returning = await openAs(browser, SAM, project);
      try {
        const second = await consent(returning.page, false);
        checkedControl("permitted", second !== id);
      } finally {
        await returning.context.close();
      }
      expect(await old.refused()).toBe(true);
      const fresh = await issuer.issue();
      await fresh.checkMember(samId, recipient);
      await enabled.getByRole("button", { name: "Disable access" }).click();
      await confirmChange(admin.page, ADMIN.password);
      await expect(settings).toBeVisible();
      checkedControl("refused", await fresh.refused());
      await member.page.reload();
      await expect(access).toContainText("An administrator must enable");
      await expect(revoke).toHaveCount(0);
      await fresh.revoke();
    } finally {
      await member.context.close();
    }
  } finally {
    await admin.context.close();
  }
}
