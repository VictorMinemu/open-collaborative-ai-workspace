import {
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  PreviewTokenResponse,
  SharedFile,
  workspaceViewerKey,
} from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { type TestClient, WEB_ORIGIN } from "./testing";
import {
  incomingApi,
  makeNote,
  replaceNote,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
} from "./testing-sharing";
import { ok } from "./testing-tool-approvals";

const isolated = "http://files.localhost:4998";
const fixture = sharingFixture({ OCW_FILE_PREVIEW_ORIGIN: isolated });
const endpoint = "/api/v1/files/preview-token";
const content = "<!doctype html><h1>Quarter review</h1>";

async function installedHeaders(who: TestClient) {
  const me = MeResponse.parse(await ok(who.request("GET", "/api/v1/me")));
  const headers = {
    origin: INSTALLED_WORKSPACE_ORIGIN,
    "x-ocw-workspace": "installed",
    "x-ocw-viewer": workspaceViewerKey({
      sessionId: me.sessionId,
      userId: me.user.id,
      organizationId: me.organization.id,
    }),
  };
  return headers;
}
async function mint(who: TestClient, ref: unknown) {
  return who.request("POST", endpoint, { ref }, { headers: await installedHeaders(who) });
}
const link = async (who: TestClient, ref: unknown) => {
  const result = await mint(who, ref);
  expect(result.status).toBe(200);
  const response = PreviewTokenResponse.parse(result.body);
  const url = new URL(response.url);
  expect(url.origin).toBe(isolated);
  expect(url.pathname).toBe("/api/v1/files/preview");
  expect(Date.parse(response.expiresAt) - Date.now()).toBeLessThanOrEqual(120000);
  return url;
};
const frame = (url: URL, extra: Record<string, string> = {}) =>
  fixture().stack.built.app.inject({
    method: "GET",
    url: url.pathname + url.search,
    headers: { host: new URL(isolated).host, "sec-fetch-dest": "iframe", ...extra },
  });
it("opens a member's current HTML version in an opaque, cookie-free installed frame and preserves web policy", async () => {
  const { sam, eve } = fixture();
  const note = await makeNote(sam, "Review.html", "", content);
  const ref = { root: "saved", savedFileId: note.id };
  const url = await link(sam, ref);
  const result = await frame(url);
  expect(result.statusCode).toBe(200);
  expect(result.payload === content).toBe(true);
  const policy = result.headers["content-security-policy"];
  expect(policy).toContain("sandbox allow-scripts");
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain(`frame-ancestors ${INSTALLED_WORKSPACE_ORIGIN};`);
  expect(result.headers["cache-control"]).toContain("no-store");
  expect(result.headers["set-cookie"]).toBeUndefined();
  expect(result.headers["referrer-policy"]).toBe("no-referrer");
  expect((await frame(url, { "sec-fetch-dest": "document" })).statusCode).toBe(403);
  expect((await frame(url, { cookie: "unrelated=fixture" })).statusCode).toBe(403);
  expect((await mint(eve, ref)).status).toBe(404);
  const normal = PreviewTokenResponse.parse(await ok(sam.request("POST", endpoint, { ref })));
  const web = await frame(new URL(normal.url));
  expect(web.statusCode).toBe(200);
  expect(web.headers["content-security-policy"]).toContain(`frame-ancestors ${WEB_ORIGIN};`);
  expect(web.headers["content-security-policy"]).not.toContain(INSTALLED_WORKSPACE_ORIGIN);
  await replaceNote(sam, note.id, note.version, "<p>Updated report</p>");
  expect((await frame(url)).statusCode).toBe(410);
});
it("rechecks shared-file access after the owner withdraws it", async () => {
  const { sam, alex, alexId } = fixture();
  const note = await makeNote(sam, "Shared.html", "", content);
  const grant = await sendShare(sam, shareFile(note, { kind: "person", id: alexId }));
  const headers = await installedHeaders(alex);
  const { ref } = SharedFile.parse(
    (await ok(alex.request("GET", incomingApi, undefined, { headers }))).items[0],
  );
  // ADR-0115: the installed recipient reaches the route, which refuses a grant they do not own like the web does.
  const refused = await alex.request("POST", `${shareApi}/revoke`, grant, { headers });
  expect(refused.status).toBe((await alex.request("POST", `${shareApi}/revoke`, grant)).status);
  expect(refused.status).toBeGreaterThanOrEqual(403);
  const url = await link(alex, ref);
  expect((await frame(url)).statusCode).toBe(200);
  await ok(sam.request("POST", `${shareApi}/revoke`, grant));
  expect((await frame(url)).statusCode).toBe(404);
  expect((await mint(alex, ref)).status).toBe(404);
});
it("retires an installed preview on expiry and on sign-out even while the same person remains a member", async () => {
  const { alex } = fixture();
  const note = await makeNote(alex, "Final.html", "", content);
  const ref = { root: "saved", savedFileId: note.id };
  const old = await link(alex, ref);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 125000);
    expect((await frame(old)).statusCode).toBe(410);
  } finally {
    vi.useRealTimers();
  }
  const fresh = await link(alex, ref);
  expect((await frame(fresh)).statusCode).toBe(200);
  expect((await alex.request("POST", "/api/auth/sign-out", {})).status).toBe(200);
  expect((await frame(fresh)).statusCode).toBe(404);
});
