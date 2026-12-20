import { expect, it } from "vitest";
import { privateMiniAppRequest } from "./mini-app-telemetry";

it("omits the outer page, exchanges and single-disclosure operations from raw HTTP traces", () => {
  const origin = "https://public.example";
  for (const target of [
    "/p",
    "/p?invalid",
    "/p/action",
    "/p/action?invalid",
    "/api/v1/mini-apps/:appId/public/activate",
    "/api/v1/mini-apps/123/public/rotate",
  ]) {
    expect(privateMiniAppRequest(target)).toBe(true);
  }
  expect(privateMiniAppRequest("/unknown", "PUBLIC.EXAMPLE:443", origin)).toBe(true);
  expect(privateMiniAppRequest("/api/v1/mini-apps", "api.example", origin)).toBe(false);
  expect(privateMiniAppRequest("/projects")).toBe(false);
});
