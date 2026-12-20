import { afterAll, beforeAll, expect, it } from "vitest";
import { egressFor } from "../../lib/egress";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { fixtureAuthorization } from "../../testing-mcp-client";
import { startMcpIssuer } from "../../testing-mcp-issuer";
import { verifyMcpBearer } from "./oauth-verify";

let server: Awaited<ReturnType<typeof startMcpIssuer>>;
beforeAll(async () => {
  server = await startMcpIssuer();
});
afterAll(() => server?.stop());
it("does not reuse a positive or indeterminate result after an upstream change", async () => {
  const token = (await fixtureAuthorization(server)).access_token;
  const accepted = async () => !!(await verifyMcpBearer(server.core, token));
  expect(await accepted()).toBe(true);
  expect(await accepted()).toBe(true);
  expect(server.counts.introspection).toBe(2);
  for (const conflict of [
    { active: false },
    { active: "yes" },
    { aud: "other" },
    { iss: "other" },
    { sub: "other" },
    { client_id: "other" },
    { scope: "chat:post" },
    { iat: 0 },
    { exp: 0 },
    { jti: "x" },
  ]) {
    server.controls.introspection = conflict;
    expect(await accepted()).toBe(false);
  }
  server.controls.introspection = {};
  server.controls.offline = true;
  expect(await accepted()).toBe(false);
  server.controls.offline = false;
  expect(await accepted()).toBe(true);
  const changed = {
    ...server.core,
    secretStore: createEnvFileSecretStore({ OCW_MCP_INTROSPECTION_SECRET: "synthetic-rotation-only" }),
  };
  expect((await verifyMcpBearer(changed, token)) === null).toBe(true);
  const hold = server.delayInspection();
  const pending = accepted();
  await hold.entered;
  server.revoke(token);
  hold.release();
  expect(await pending).toBe(false);
  expect(await accepted()).toBe(false);
});
it("an ordinary outbound request cannot reuse the pinned issuer channel", async () => {
  const count = server.counts.introspection;
  await expect(egressFor(server.core.env).fetch(server.policy.profile.introspection)).rejects.toMatchObject({
    code: "platform_host",
  });
  expect(server.counts.introspection).toBe(count);
});
