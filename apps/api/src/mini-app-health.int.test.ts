import { HealthResponse } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestStack } from "./testing";

describe.each([false, true])("configured viewer %s", (configured) => {
  let stack: TestStack;
  beforeAll(async () => {
    stack = await startTestStack({
      env: configured
        ? {
            OCW_APP_VIEWER_ORIGIN: "http://VIEWER.localhost:4999/",
            OCW_APP_PUBLIC_ORIGIN: "http://public.localhost:4999",
          }
        : {},
    });
  });
  afterAll(async () => stack?.stop());
  it("only advertises the optional viewer, keeps old health clients working and closes the public host", async () => {
    const response = await stack.built.app.inject({ method: "GET", url: "/health" });
    const data = HealthResponse.parse(response.json());
    expect(data).toMatchObject({ appViewerOrigin: configured ? "http://viewer.localhost:4999" : null });
    expect(HealthResponse.safeParse({ ...data, appViewerOrigin: undefined }).success).toBe(true);
    expect(response.body).not.toContain("public.localhost");
    if (configured) {
      for (const url of ["/p", "/health", "/api/v1/me"]) {
        expect(
          (await stack.built.app.inject({ method: "GET", url, headers: { host: "public.localhost:4999" } }))
            .statusCode,
        ).toBe(404);
      }
    } else {
      expect(
        (
          await stack.built.app.inject({
            method: "GET",
            url: "/api/v1/mini-apps/viewer/abi-1",
            headers: { host: "viewer.localhost:4999", "sec-fetch-dest": "iframe" },
          })
        ).statusCode,
      ).toBe(404);
    }
  });
});
