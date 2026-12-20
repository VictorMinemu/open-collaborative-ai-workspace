import { get } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, type TestStack, WEB_ORIGIN } from "./testing";

const origin = "http://files-public.localhost:6890";
const host = new URL(origin).host;
let stack: TestStack;
beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_PUBLIC_FILE_ORIGIN: origin, OCW_FILE_PREVIEW_ORIGIN: "http://preview.localhost:6890" },
  });
}, 180000);
afterAll(async () => {
  await stack?.stop();
});
it("keeps the isolated file site out of session, preview, CORS, fallback and upgrade routes", async () => {
  const { app } = stack.built;
  expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
  const shell = await app.inject({ url: "/shared-file", headers: { host } });
  expect(shell.statusCode).toBe(200);
  expect(shell.headers["set-cookie"]).toBeUndefined();
  expect(shell.headers["access-control-allow-credentials"]).toBeUndefined();
  for (const url of [
    "/api/auth/get-session",
    "/api/v1/files/preview",
    "/api/v1/me",
    "/openapi.json",
    "/docs",
    "/ws",
    "/health",
    "/",
    "/shared-file?token=sensitive",
    "/shared-file/",
    "/shared-file/exchange",
    "/x/../shared-file",
    "/%73hared-file",
    "/shared-file%2Fexchange",
  ]) {
    // URL-based clients normalize dot segments before the listener sees them.
    // Supply the literal request target to the loopback test server.
    const refused = await new Promise<{
      statusCode: number | undefined;
      headers: import("node:http").IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      get(stack.baseUrl, { path: url, headers: { host } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () =>
          resolve({
            statusCode: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      }).once("error", reject);
    });
    expect(refused.statusCode, url).toBe(404);
    expect(refused.headers["cache-control"]).toContain("no-store");
    expect(refused.headers["referrer-policy"]).toEqual("no-referrer");
    expect(refused.headers["set-cookie"]).toBeUndefined();
    expect(refused.body).not.toContain("sensitive");
  }
  for (const method of ["HEAD", "OPTIONS", "POST", "PUT", "DELETE"] as const) {
    const res = await app.inject({
      method,
      url: "/shared-file",
      headers: { host, origin: WEB_ORIGIN, "access-control-request-method": "GET" },
    });
    expect(res.statusCode, method).toBe(404);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  }
  for (const headers of [
    { host: "localhost:4999" },
    { host: "preview.localhost:6890" },
    { host: "localhost:4999", "x-forwarded-host": host },
    { host, "x-forwarded-host": "localhost:4999" },
    { host, "x-forwarded-host": host },
    { host: "files-public.localhost.:6890" },
    { host, "sec-fetch-dest": "iframe" },
    { host, "sec-websocket-key": "refused" },
    { host, authorization: "Bearer irrelevant" },
    { host, cookie: "irrelevant=1" },
  ]) {
    const res = await app.inject({ url: "/shared-file", headers });
    expect(res.statusCode).toBe(404);
  }
  expect(
    (await app.inject({ url: "/health", headers: { host: "files-public.localhost.:6890" } })).statusCode,
  ).toBe(404);
});
