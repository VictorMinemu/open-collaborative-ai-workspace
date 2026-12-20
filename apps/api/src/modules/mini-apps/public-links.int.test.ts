import { MINI_APP_PUBLIC_PATH, MiniAppLinkReveal } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../app";
import { ok, type SkillsStack } from "../../testing-skills";
import { seedDocument } from "./fixtures";
import {
  activateAs,
  activation,
  approvePublic,
  publicOrigin,
  publicPath,
  publicStack,
} from "./public-fixtures";
import { appRoute } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await publicStack();
});
afterAll(async () => s?.stop());

it("redeems one request once, rotates the same approved copy, and never lists or stores a handle", async () => {
  const { review, scope, appId } = await approvePublic(s);
  const path = publicPath(appId);
  expect((await s.leo.request("POST", path + "/activate", activation(review))).status).not.toBe(200);
  expect((await s.mia.request("POST", path + "/activate", activation(review))).status).not.toBe(200);
  const results = await Promise.all([activateAs(s, review), activateAs(s, review)]);
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  const first = MiniAppLinkReveal.parse(results.find((r) => r.status === 200)?.body);
  const href = new URL(first.url);
  expect(href.origin + href.pathname).toBe(publicOrigin + MINI_APP_PUBLIC_PATH);
  expect(href.search).toBe("");
  expect(href.hash).toMatch(/^#[a-zA-Z0-9_-]{43}$/);
  const fetchDetails = () => ok(s.sam.request("GET", appRoute(appId)));
  const details = await fetchDetails();
  expect(details.publicAccess.links).toEqual([first.link]);
  expect(JSON.stringify(details)).not.toContain(href.hash.slice(1));
  const table = await s.su.query(
    "select to_jsonb(l)::text as link from app.mini_app_links l where app_id=$1",
    [appId],
  );
  expect(table.rows[0].link).not.toContain(href.hash.slice(1));
  const rotate = { scope, linkId: first.link.id, revision: first.link.revision };
  const next = MiniAppLinkReveal.parse(await ok(s.sam.request("POST", path + "/rotate", rotate)));
  expect(next.url).not.toBe(first.url);
  expect(next.link.expiresAt).toBe(first.link.expiresAt);
  expect((await s.sam.request("POST", path + "/rotate", rotate)).status).not.toBe(200);
  const retire = { scope, linkId: next.link.id, revision: next.link.revision };
  await ok(s.sam.request("POST", path + "/revoke", retire));
  expect((await fetchDetails()).publicAccess.links).toEqual([]);
  expect((await activateAs(s, review)).status).not.toBe(200);
  expect((await s.sam.request("POST", path + "/rotate", retire)).status).not.toBe(200);
});

it("requires a fresh preview for changed data before activation and retires links on unpublish", async () => {
  const old = await approvePublic(s);
  await seedDocument(s, old.appId, old.collectionId, s.anaId, { site: "New row", due: "2027-05-20" });
  expect((await activateAs(s, old.review)).status).not.toBe(200);
  const { scope, review, appId } = await approvePublic(s, true);
  const result = MiniAppLinkReveal.parse(await ok(activateAs(s, review)));
  const path = appRoute(appId);
  await ok(s.sam.request("POST", path + "/unpublish", { scope }));
  expect(
    (
      await s.sam.request("POST", publicPath(appId) + "/rotate", {
        scope,
        linkId: result.link.id,
        revision: result.link.revision,
      })
    ).status,
  ).not.toBe(200);
});

it("rejects the previous serving instance after a disable and re-enable cycle", async () => {
  const { appId, review } = await approvePublic(s);
  const link = MiniAppLinkReveal.parse(await ok(activateAs(s, review)));
  const options = { logger: false, secretStore: s.stack.built.core.secretStore } as const;
  const off = await buildApp(
    { ...s.stack.env, OCW_APP_PUBLIC_ENABLED: "off", miniAppPublicEnabled: false },
    options,
  );
  try {
    await off.app.ready();
    const enabled = await buildApp(s.stack.env, options);
    try {
      await enabled.app.ready();
      const details = await ok(s.sam.request("GET", appRoute(appId)));
      expect(details.publicAccess.enabled).toBe(false);
      expect(details.publicAccess.links).toEqual([]);
      expect(
        (await s.su.query("select revoked_at from app.mini_app_links where id=$1", [link.link.id])).rows[0]
          .revoked_at,
      ).toBeTruthy();
      expect((await activateAs(s, review)).status).not.toBe(200);
    } finally {
      await enabled.close();
    }
  } finally {
    await off.close();
  }
});
