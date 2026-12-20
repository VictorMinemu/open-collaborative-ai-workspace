import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createIdentity, type FirstPartyCall, type FirstPartyReply, type Transport } from "./identity";
import { startMobile } from "./startup";

const origin = "https://work.example.test";
const me = {
  user: { id: randomUUID(), name: "Test member", email: "owner@example.test", image: null },
  organization: { id: randomUUID(), role: "standard", slug: "test", name: "Test" },
  sessionId: randomUUID(),
};
const expiry = new Date(Date.now() + 60000).toISOString();
const credentials = { email: me.user.email, password: "temporary-fixture" };
const access = "header.payload.signature";
const config = startMobile("ios", "production", origin, "dev.ocw.mobile");
if (config.screen !== "signed-out") throw Error("Missing fixture origin");
const workspace = config.workspace;
const signal = new AbortController().signal;
function fixture(adjust?: (r: FirstPartyReply, c: FirstPartyCall) => FirstPartyReply) {
  const history: FirstPartyCall[] = [];
  const discard = vi.fn();
  const channel: Transport = {
    discard,
    async exchange(call) {
      history.push(call);
      const path = new URL(call.url).pathname;
      const body =
        path === "/api/auth/get-session"
          ? {
              user: { id: me.user.id },
              session: { id: me.sessionId, userId: me.user.id, expiresAt: expiry, token: "cookie-only" },
            }
          : path === "/api/auth/token"
            ? { token: access }
            : path === "/api/v1/me"
              ? me
              : {};
      const reply = { status: 200, url: call.url, body };
      return adjust?.(reply, call) ?? reply;
    },
  };
  return { identity: createIdentity(workspace, channel), history, discard };
}

it("uses the existing first-party endpoints, a separate cookie jar and a short-lived bearer projection", async () => {
  const { identity, history, discard } = fixture();
  const active = await identity.signIn(credentials, signal);
  expect(active.owner).toEqual({
    userId: me.user.id,
    organizationId: me.organization.id,
    sessionId: me.sessionId,
  });
  expect(active.expiresAt).toBeLessThanOrEqual(Date.parse(expiry));
  expect(JSON.stringify(active)).not.toMatch(/cookie-only|header\.payload|temporary-fixture/);
  await active.request("GET", "/approvals-inbox");
  expect(history.map((r) => r.url.slice(origin.length))).toEqual([
    "/api/auth/sign-in/email",
    "/api/auth/get-session",
    "/api/auth/token",
    "/api/v1/me",
    "/api/v1/approvals-inbox",
  ]);
  for (const [i, r] of history.entries()) {
    expect(r.headers.origin).toBe(origin);
    expect(r.headers["x-ocw-client"]).toBe("mobile");
    expect(r.cookies).toBe(i < 3);
    expect(r.headers.authorization).toBe(i < 3 ? undefined : "Bearer " + access);
    expect(r.url).not.toContain("temporary-fixture");
  }
  await identity.refresh(active.owner, signal);
  await identity.signOut();
  expect(history.at(-1)?.url).toBe(origin + "/api/auth/sign-out");
  expect(discard).toHaveBeenCalled();
  await expect(active.request("GET", "/approvals-inbox")).rejects.toMatchObject({ code: "expired" });
});

it("drops redirects, wrong users, revoked sessions, mixed organizations and stale credentials", async () => {
  for (const adjust of [
    (r: FirstPartyReply) => ({ ...r, status: 307 }),
    (r: FirstPartyReply) => ({ ...r, url: "https://other.invalid/api/v1/me" }),
    (r: FirstPartyReply) => ({ ...r, status: 401 }),
    (r: FirstPartyReply, c: FirstPartyCall) =>
      c.url.endsWith("/me") ? { ...r, body: { ...me, sessionId: randomUUID() } } : r,
    (r: FirstPartyReply, c: FirstPartyCall) => (c.url.endsWith("/get-session") ? { ...r, body: null } : r),
    (r: FirstPartyReply, c: FirstPartyCall) => (c.url.endsWith("/token") ? { ...r, body: { token: "" } } : r),
  ]) {
    const { identity, discard } = fixture(adjust);
    await expect(identity.signIn(credentials, signal)).rejects.toThrow();
    expect(discard).toHaveBeenCalled();
  }
  const { identity } = fixture();
  const active = await identity.signIn(credentials, signal);
  for (const name of ["userId", "organizationId", "sessionId"]) {
    await expect(identity.refresh({ ...active.owner, [name]: randomUUID() }, signal)).rejects.toMatchObject({
      code: "expired",
    });
  }
});
it("refuses malformed payloads, paths, old requests and cross-origin handoffs without replay", async () => {
  const { identity, history } = fixture();
  await expect(identity.signIn({ ...credentials, email: "not an email" }, signal)).rejects.toThrow();
  expect(history).toHaveLength(0);
  const s = await identity.signIn(credentials, signal);
  const n = history.length;
  for (const path of [
    "https://example.test",
    "//elsewhere.test",
    "/../auth/token",
    "/me/%2e%2e/secret",
    "/admin",
    "/me/notices#x",
    "/me/notices?url=https://other.invalid",
  ]) {
    await expect(s.request("GET", path)).rejects.toThrow();
  }
  expect(history).toHaveLength(n);
  const c = new AbortController();
  c.abort();
  await expect(identity.refresh(s.owner, c.signal)).rejects.toThrow();
  expect(history).toHaveLength(n);
});
it("discards credentials on local logout even if the network fails and never includes a remote message", async () => {
  const { identity, discard } = fixture((r, c) =>
    c.url.endsWith("sign-out") ? { ...r, status: 503, body: { message: "private value" } } : r,
  );
  await identity.signIn(credentials, signal);
  const result = await identity.signOut();
  expect(result).toBe(false);
  expect(discard).toHaveBeenCalled();
});
