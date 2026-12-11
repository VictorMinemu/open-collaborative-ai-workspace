import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BuiltApp, buildApp } from "./app";
import { startTestStack, type TestStack } from "./testing";

// Phase 07.25-06 (D-34, D-35): with OCW_FILE_PREVIEW_ORIGIN set, the preview host reaches only the preview route and
// the app's own hosts stop serving it; without it nothing changes. The route itself is plan 27's.
const PREVIEW_ORIGIN = "http://preview.localhost:4998";
const PREVIEW_HOST = "preview.localhost:4998";
const API_HOST = "localhost:4999";

let stack: TestStack;
/** The same database and Redis, built without the variable: the default install. */
let plain: BuiltApp;

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_FILE_PREVIEW_ORIGIN: PREVIEW_ORIGIN } });
  plain = await buildApp({ ...stack.env, OCW_FILE_PREVIEW_ORIGIN: null }, { logger: false });
  await plain.app.ready();
});
afterAll(async () => {
  await plain?.close();
  await stack?.stop();
});

const notFound = { error: { code: "not_found", message: "Not found" } };

describe("with OCW_FILE_PREVIEW_ORIGIN", () => {
  it("/health reports filePreviewOrigin", async () => {
    const res = await stack.built.app.inject({ method: "GET", url: "/health", headers: { host: API_HOST } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", filePreviewOrigin: PREVIEW_ORIGIN });
  });

  it("a request to /api/v1/me with the preview Host answers 404 not_found", async () => {
    const res = await stack.built.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { host: PREVIEW_HOST },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(notFound);
  });

  it("/health with the preview Host answers 404", async () => {
    for (const host of [PREVIEW_HOST, "PREVIEW.localhost:4998"]) {
      const res = await stack.built.app.inject({ method: "GET", url: "/health", headers: { host } });
      expect(res.statusCode, host).toBe(404);
      expect(res.json()).toEqual(notFound);
    }
  });

  it("other methods and look-alike paths on the preview host answer 404 before any route", async () => {
    for (const [method, url] of [
      ["POST", "/api/v1/files/preview-token"],
      ["POST", "/api/v1/files/preview"],
      ["HEAD", "/api/v1/files/preview"],
      ["OPTIONS", "/api/v1/files/preview"],
      ["GET", "/api/v1/files/preview/x"],
      ["GET", "/api/v1/files/%70review"],
      ["POST", "/api/auth/sign-in/email"],
    ] as const) {
      const res = await stack.built.app.inject({
        method,
        url,
        headers: { host: PREVIEW_HOST, origin: PREVIEW_ORIGIN, "access-control-request-method": "GET" },
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      // CORS never answers for the preview host: the guard runs before the CORS hook.
      expect(res.headers["access-control-allow-origin"], `${method} ${url}`).toBeUndefined();
    }
  });

  it("GET /api/v1/files/preview with the app's API host answers 404 when the origin is set", async () => {
    const res = await stack.built.app.inject({
      method: "GET",
      url: "/api/v1/files/preview?t=x",
      headers: { host: API_HOST },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(notFound);
  });

  it("the app's routes keep answering on the app's hosts", async () => {
    const res = await stack.built.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { host: API_HOST },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("without OCW_FILE_PREVIEW_ORIGIN", () => {
  it("nothing changes: /health answers filePreviewOrigin null and /api/v1/me answers 401 on any Host", async () => {
    for (const host of [API_HOST, PREVIEW_HOST]) {
      const health = await plain.app.inject({ method: "GET", url: "/health", headers: { host } });
      expect(health.statusCode, host).toBe(200);
      expect(health.json()).toMatchObject({ status: "ok", filePreviewOrigin: null });
      const me = await plain.app.inject({ method: "GET", url: "/api/v1/me", headers: { host } });
      expect(me.statusCode, host).toBe(401);
    }
  });
});
