import { get } from "node:http";
import {
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  MiniAppMount,
  MiniAppRpcReply,
  type MiniAppScope,
  workspaceViewerKey,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { twelvePagePdf } from "../../../e2e/support/pdf-fixtures";
import { TestClient, type TestStack, WEB_ORIGIN } from "./testing";
import { startDesktopViewers } from "./testing-desktop-viewers";

const host = "viewer.localhost:4999";
const api = "localhost:4999";
const path = "/api/v1/mini-apps/viewer/abi-1";
const preview = "files.localhost:4999";
const external = "public.localhost:4999";
let stack: TestStack;
let workspace: Awaited<ReturnType<typeof startDesktopViewers>>;
beforeAll(async () => {
  workspace = await startDesktopViewers(4999);
  stack = workspace.stack;
});
afterAll(async () => workspace?.stop());

describe("mini app viewer host", () => {
  it("uses a current installed member mount, rechecks a changed release and withdraws a revoked grant", async () => {
    const seeded = await workspace.seed(twelvePagePdf());
    const member = new TestClient(stack.baseUrl);
    const signed = await member.request("POST", "/api/auth/sign-in/email", {
      email: seeded.email,
      password: seeded.password,
    });
    expect(signed.status).toBe(200);
    const me = MeResponse.parse((await member.request("GET", "/api/v1/me")).body);
    const headers = {
      origin: INSTALLED_WORKSPACE_ORIGIN,
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": workspaceViewerKey({
        sessionId: me.sessionId,
        userId: me.user.id,
        organizationId: me.organization.id,
      }),
    };
    const base = `/api/v1/mini-apps/${seeded.scope.appId}/`;
    const post = (verb: string, body: unknown, extra = {}) =>
      member.request("POST", base + verb, body, { headers: { ...headers, ...extra } });
    const open = async (scope: MiniAppScope) => {
      const answer = await post("mounts", { scope });
      expect(answer.status).toBe(200);
      const opened = MiniAppMount.parse(answer.body);
      expect(opened.scope).toEqual(scope);
      return { mountId: opened.mountId, handle: opened.handle, scope };
    };
    expect((await post("mounts", { scope: seeded.scope }, { "x-ocw-viewer": "different" })).status).toBe(403);
    const previous = await open(seeded.scope);
    const reply = await post("rpc", {
      ...previous,
      seq: 1,
      call: { op: "ocw.db.query", alias: "visits", query: {} },
    });
    expect(reply.status).toBe(200);
    expect(MiniAppRpcReply.parse(reply.body).result).toMatchObject({
      kind: "page",
      rows: [{ values: { site: "East warehouse" } }],
    });
    expect((await post("renew", previous)).status).toBe(200);
    const changed = await seeded.changeVersion();
    expect(changed.generation).toBeGreaterThan(seeded.scope.generation);
    expect((await post("renew", previous)).status).toBe(404);
    const current = await open(changed);
    await seeded.access(false);
    expect((await post("renew", current)).status).toBe(404);
    expect((await post("mounts", { scope: changed })).status).toBe(404);
    await seeded.access(true);
    expect((await post("close", await open(changed))).status).toBe(200);
    // ADR-0115: other installed member writes reach the route's own grain check like the web origin.
    const preview = `${base}access/preview`;
    const fromWeb = await member.request("POST", preview, {});
    const fromDesktop = await member.request("POST", preview, {}, { headers });
    expect(fromDesktop.status).toBe(fromWeb.status);
    expect(fromDesktop.status).not.toBe(403);
    const { "x-ocw-viewer": _viewer, ...unbound } = headers;
    expect((await member.request("POST", preview, {}, { headers: unbound })).status).toBe(403);
    await seeded.reviseHtml();
    await seeded.withdrawHtml();
  });
  it("serves the exact installed member parent independently of request origin", async () => {
    const configured = await stack.built.app.inject({
      method: "GET",
      url: path,
      headers: { host, "sec-fetch-dest": "iframe" },
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.body).toContain('data-desktop="ocw-app://workspace"');
    const policy = String(configured.headers["content-security-policy"]);
    const parents = policy.split("; ").filter((v) => v.startsWith("frame-ancestors "));
    expect(parents).toEqual([`frame-ancestors ${WEB_ORIGIN} ocw-app://workspace`]);
    expect(configured.body).toContain('data-public=""');
    for (const origin of ["ocw-app://workspace", "ocw-app://workspace.other", "null"]) {
      const response = await stack.built.app.inject({
        method: "GET",
        url: path,
        headers: { host, origin, "sec-fetch-dest": "iframe" },
      });
      expect(response.statusCode).toBe(origin === "null" ? 200 : 403);
      if (origin === "null") {
        expect(response.body).toBe(configured.body);
        expect(response.headers["content-security-policy"]).toBe(policy);
      } else expect(response.body).not.toContain("data-desktop");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
  });
  it("returns fixed, cache-free HTML with no ambient or network authority", async () => {
    const response = await stack.built.app.inject({
      method: "GET",
      url: path,
      headers: { host, "sec-fetch-dest": "iframe" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Viewer ready");
    expect(response.headers["content-security-policy"]).toContain(`frame-ancestors ${WEB_ORIGIN}`);
    expect(response.headers["content-security-policy"]).toContain("sandbox allow-scripts");
    expect(response.headers["content-security-policy"]).toContain("connect-src 'none'");
    expect(response.headers["content-security-policy"]).toContain("script-src 'sha256-");
    expect(response.headers["content-security-policy"]).not.toContain("unsafe-");
    expect(response.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["cache-control"]).toContain("no-store");
    for (const key of [
      "set-cookie",
      "x-frame-options",
      "location",
      "access-control-allow-credentials",
      "access-control-allow-origin",
    ])
      expect(response.headers[key], key).toBeUndefined();
  });
  it("refuses the raw dot target, even though URL-based test clients normalize it before sending", async () => {
    for (const authority of [host, api, external]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = get(
          {
            hostname: "127.0.0.1",
            port: new URL(stack.baseUrl).port,
            path: path.replace("/viewer/", "/x/../viewer/"),
            headers: { host: authority, "sec-fetch-dest": "iframe" },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
      });
      expect(status, authority).toBe(404);
    }
  });
  it("denies other destinations, credentials, aliases, methods and inconsistent proxy headers", async () => {
    for (const headers of [
      { host: api },
      { host: preview },
      { host: external },
      { host: "viewer.localhost:1234" },
      { host, cookie: "ocw=synthetic" },
      { host, authorization: "Bearer synthetic" },
      { host, "sec-fetch-dest": "document" },
      { host, "content-length": "2" },
      { host, "x-forwarded-host": api },
      { host: api, "x-forwarded-host": host },
      { host, "x-forwarded-proto": "https" },
      { host, forwarded: "host=example.test" },
    ]) {
      const response = await stack.built.app.inject({
        method: "GET",
        url: path,
        headers: { "sec-fetch-dest": "iframe", ...headers },
      });
      expect(response.statusCode, JSON.stringify(headers)).toBe(404);
      expect(response.headers["cache-control"]).toContain("no-store");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    for (const other of [
      host,
      external,
      "viewer.localhost.:4999",
      "viewer.localhost:4888",
      "VIEWER.localhost:4999",
    ]) {
      for (const url of [
        "/health",
        "/api/v1/me",
        "/api/auth/sign-in/email",
        "/ws",
        "/api/v1/files/preview",
        `${path}/`,
        `${path}?test`,
        path.replace("viewer", "%76iewer"),
        path.replace("/viewer/", "%2Fviewer/"),
      ]) {
        const response = await stack.built.app.inject({
          method: "GET",
          url,
          headers: { host: other, "sec-fetch-dest": "iframe" },
        });
        expect(response.statusCode, other + url).toBe(404);
        expect(response.headers["set-cookie"]).toBeUndefined();
      }
    }
    for (const method of ["POST", "PUT", "OPTIONS", "HEAD", "DELETE", "PATCH"] as const) {
      const response = await stack.built.app.inject({
        method,
        url: path,
        headers: { host, origin: WEB_ORIGIN, "access-control-request-method": "GET" },
      });
      expect(response.statusCode, method).toBe(404);
      expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });
  it("never serves a decoded viewer path from the member host or changes the Files policy", async () => {
    for (const url of [path, path.replace("viewer", "%76iewer"), path.replace("/viewer/", "/x/../viewer/")]) {
      expect(
        (
          await stack.built.app.inject({
            method: "GET",
            url,
            headers: { host: api, "sec-fetch-dest": "iframe" },
          })
        ).statusCode,
      ).toBe(404);
    }
    expect(
      (await stack.built.app.inject({ method: "GET", url: "/api/v1/me", headers: { host: api } })).statusCode,
    ).toBe(401);
    expect(
      (await stack.built.app.inject({ method: "GET", url: "/api/v1/files/preview", headers: { host: api } }))
        .statusCode,
    ).toBe(404);
  });
});
