import {
  miniAppLimits as limits,
  MINI_APP_ACTION_PATH,
  MINI_APP_PUBLIC_PATH,
  MINI_APP_VIEWER_PATH,
  MiniAppPublicResponse,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { activePublic, publicOrigin, publicStack, viewerOrigin } from "./public-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await publicStack();
});
afterAll(async () => s?.stop());

const host = new URL(publicOrigin).host;
const actionHeaders = {
  host,
  origin: publicOrigin,
  "sec-fetch-site": "same-origin",
  "sec-fetch-dest": "empty",
  "content-type": "application/json",
};
function post(payload: object | string, headers: Record<string, string> = {}, url = MINI_APP_ACTION_PATH) {
  return s.stack.built.app.inject({
    method: "POST",
    url,
    headers: { ...actionHeaders, ...headers },
    payload,
  });
}
function isolated(result: { headers: Record<string, unknown> }) {
  expect(result.headers["cache-control"]).toBe("no-store");
  expect(result.headers["referrer-policy"]).toBe("no-referrer");
  for (const key of [
    "location",
    "access-control-allow-credentials",
    "access-control-allow-origin",
    "set-cookie",
  ]) {
    expect(result.headers[key]).toBeUndefined();
  }
}
it("restricts exchange to the exact anonymous host with credentialless JSON and a same-origin request", async () => {
  const { handle, review } = await activePublic(s);
  const action = { op: "open", handle };
  const result = await post(action);
  expect(result.statusCode).toBe(200);
  isolated(result);
  expect(MiniAppPublicResponse.parse(result.json())).toEqual({
    approvedAt: expect.any(String),
    projection: review.projection,
  });
  const member = new URL(s.stack.env.OCW_PUBLIC_API_URL).host;
  const variants: Record<string, string>[] = [
    { host: member },
    { host: new URL(viewerOrigin).host },
    { origin: "null" },
    { origin: s.stack.env.OCW_PUBLIC_WEB_URL },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-dest": "document" },
    { "content-type": "text/plain" },
    { cookie: "example=untrusted" },
    { authorization: "Bearer untrusted" },
    { "x-forwarded-host": member },
  ];
  for (const headers of variants) {
    const deny = await post(action, headers);
    expect(deny.statusCode).toBe(404);
    isolated(deny);
    expect(deny.body).not.toContain(handle);
  }
  for (const url of [
    MINI_APP_ACTION_PATH + "?q=example",
    MINI_APP_ACTION_PATH + "/",
    MINI_APP_VIEWER_PATH,
    MINI_APP_PUBLIC_PATH,
    "/api/v1/mini-apps",
    "/health",
  ]) {
    const deny = await post(action, {}, url);
    expect(deny.statusCode).toBe(404);
    isolated(deny);
  }
});

it("uses uniform non-reflecting refusals for malformed, expired, unknown and oversize actions before member errors", async () => {
  const { handle } = await activePublic(s);
  const response = await post({ op: "open", handle: "A".repeat(43) });
  expect(response.statusCode).toBe(404);
  isolated(response);
  for (const payload of [
    { op: "query", handle },
    { op: "subscribe", handle },
    { op: "export", handle },
    { op: "open", handle, organizationId: s.orgA },
    { op: "check", handle: "invalid" },
    "{" + handle,
    { op: "open", handle, extra: "x".repeat(limits.requestBytes) },
  ]) {
    const result = await post(payload);
    expect(result.statusCode).toBe(response.statusCode);
    expect(result.body).toEqual(response.body);
    expect(result.body).not.toContain(handle);
    isolated(result);
  }
  for (const method of ["GET", "HEAD", "OPTIONS", "DELETE"] as const) {
    const deny = await s.stack.built.app.inject({
      method,
      url: MINI_APP_ACTION_PATH,
      headers: actionHeaders,
    });
    expect(deny.statusCode).toBe(404);
    isolated(deny);
  }
});
