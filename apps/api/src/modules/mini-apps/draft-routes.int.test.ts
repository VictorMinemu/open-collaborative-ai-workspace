import { randomUUID } from "node:crypto";
import { MiniAppDraft } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { miniAppStack, privateInput } from "./fixtures";

const path = "/api/v1/mini-apps/drafts";
let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("allows a fresh owner read only, downloads inert original bytes and invalidates discarded links", async () => {
  const input = privateInput();
  const create = () => s.ana.request("POST", path, input);
  const draft = MiniAppDraft.parse(await ok(create()));
  expect(await ok(create())).toEqual(draft);
  const url = path + "/" + draft.versionId;
  const inspect = async (client: TestClient, dest = "empty") =>
    fetch(s.stack.baseUrl + url + "/source", {
      headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader, "sec-fetch-dest": dest },
    });
  const hidden = await fails(s.sam.request("GET", path + "/" + randomUUID()), 404);
  for (const who of [s.sam, s.lia, s.leo, s.mia]) {
    expect(await ok(who.request("GET", path))).toEqual({ drafts: [] });
    expect(await fails(who.request("GET", url), 404)).toEqual(hidden);
    expect(await fails(who.request("POST", url + "/discard", {}), 404)).toEqual(hidden);
    expect((await inspect(who)).status).toBe(404);
  }
  expect(await ok(s.ana.request("GET", url))).toEqual(draft);
  const source = await inspect(s.ana);
  expect(source.headers.get("cache-control")).toContain("no-store");
  expect(source.headers.get("content-disposition")).toBe('attachment; filename="mini-app-source.txt"');
  expect(source.headers.get("content-type")).toMatch(/^text\/plain/);
  expect(source.headers.get("x-content-type-options")).toBe("nosniff");
  expect(source.headers.get("location")).toBeNull();
  expect(await source.text()).toBe(input.source);
  expect((await inspect(s.ana, "iframe")).status).toBe(404);
  expect((await ok(s.ana.request("GET", path))).drafts).toHaveLength(1);
  await ok(s.ana.request("POST", url + "/discard", {}));
  expect(await fails(s.ana.request("GET", url), 404)).toEqual(hidden);
  expect((await inspect(s.ana)).status).toBe(404);
  expect(await ok(s.ana.request("GET", path))).toEqual({ drafts: [] });
  expect(JSON.stringify(draft)).not.toContain("staging/");
});

it("keeps CSRF and author checks, refusing forged inputs without creating an app", async () => {
  const input = privateInput();
  const result = await fetch(s.stack.baseUrl + path, {
    method: "POST",
    headers: { cookie: s.mia.cookieHeader, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  expect(result.status).toBe(403);
  for (const origin of ["null", "https://untrusted.invalid", "http://viewer.localhost:4999"])
    await fails(s.mia.request("POST", path, input, { headers: { origin } }), 403);
  await fails(s.mia.request("POST", path, { ...input, reviewerId: s.samId }), 400);
  await fails(s.mia.request("POST", path, { ...input, source: "<script>ignored</script>" }), 400);
  expect(await ok(s.mia.request("GET", path))).toEqual({ drafts: [] });
});

it("refuses creation without isolated setup", async () => {
  const previous = s.stack.built.core.env.miniAppViewerOrigin;
  try {
    s.stack.built.core.env.miniAppViewerOrigin = null;
    await fails(s.mia.request("POST", path, privateInput()), 503, "mini_app_setup");
  } finally {
    s.stack.built.core.env.miniAppViewerOrigin = previous;
  }
});
