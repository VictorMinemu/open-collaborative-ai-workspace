import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Notice } from "../../../packages/contracts/src/notices";
import { type Access, type Identity, MobileError, type Request } from "./identity";
import { createNavigation, workspaceUrl } from "./navigation";
import type { AlertState } from "./notification-consent";

const workspace = {
  platform: "ios",
  environment: "sandbox",
  appId: "dev.ocw.mobile.synthetic",
  origin: "https://127.0.0.1:6978",
} as const;
const owner = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
const who = { email: "test@example.test", password: "fixture-password" };
const notice: Notice = {
  id: randomUUID(),
  kind: "reminder",
  source: "reminder",
  agentId: null,
  title: "Note",
  body: "Look",
  link: { kind: "usage" },
  state: "open",
  silent: false,
  seenAt: null,
  doneAt: null,
  snoozedUntil: null,
  createdAt: new Date().toISOString(),
};
function fixture() {
  const options = { gone: false, notice, permission: "off" as AlertState };
  const send = vi.fn<Request>(async (method, path) => {
    if (path === "/approvals-inbox") return { total: 0, items: [], byConversation: {} };
    if (path === "/me/notices/count") return { unseen: 0 };
    if (path.startsWith("/me/notices?"))
      return { items: options.gone ? [] : [options.notice], nextCursor: null };
    if (path === "/me/notices/" + notice.id && !options.gone) {
      if (method === "PATCH")
        options.notice = { ...options.notice, state: "seen", seenAt: new Date().toISOString() };
      return options.notice;
    }
    throw new MobileError("missing");
  });
  const access: Access = { owner, expiresAt: Date.now() + 60000, request: send };
  const identity = {
    signIn: vi.fn(async () => access),
    refresh: vi.fn(async () => access),
    retire: vi.fn(),
    signOut: vi.fn(async () => true),
    invalidate: vi.fn(),
    discard: vi.fn(async () => {}),
  } satisfies Identity;
  const notifications = {
    beforeResume: vi.fn(async () => {}),
    beforeLogin: vi.fn(async () => {}),
    retire: vi.fn(async () => {}),
    refresh: vi.fn(async () => options.permission),
    enable: vi.fn(async () => "on" as const),
    disable: vi.fn(async () => "off" as const),
  };
  const open = vi.fn(async () => {});
  const nav = createNavigation(workspace, identity, notifications, open);
  return { nav, gate: nav.gate, identity, access, notifications, open, send, options };
}
it("requires another live read to show a notice, checks the owner again for handoff and starts from current rows on Back", async () => {
  const f = fixture();
  await f.gate.signIn(who);
  expect(f.gate.snapshot()).toMatchObject({ state: "ready", page: { screen: "inbox", tab: "approvals" } });
  await f.nav.list("notices");
  await f.nav.notice(notice.id, "open");
  expect(f.gate.snapshot()).toMatchObject({ state: "ready", page: { screen: "notice", notice } });
  await f.nav.openNotice(notice);
  expect(f.open).toHaveBeenCalledWith(workspace.origin + "/agent/usage");
  expect(f.identity.refresh).toHaveBeenCalledTimes(3);
  await f.nav.change(notice, { state: "seen" }, "open");
  expect(f.gate.snapshot()).toMatchObject({
    state: "ready",
    page: { screen: "inbox", tab: "notices", inbox: { notices: [{ state: "seen" }] } },
  });
  f.options.gone = true;
  await f.nav.notice(notice.id, "open");
  expect(f.gate.snapshot()).toEqual({ state: "unavailable" });
  await f.nav.openNotice(notice);
  expect(f.open).toHaveBeenCalledOnce();
  f.gate.dispose();
});
it("does not enable from a refresh, follows foreground and token invalidations only in the original session", async () => {
  const f = fixture();
  await f.gate.signIn(who);
  await f.nav.settings("refresh");
  expect(f.gate.snapshot()).toMatchObject({ state: "ready", page: { screen: "settings", status: "off" } });
  expect(f.notifications.enable).not.toHaveBeenCalled();
  await f.nav.settings("enable");
  expect(f.notifications.enable).toHaveBeenCalledOnce();
  await f.nav.settings("disable");
  expect(f.notifications.disable).toHaveBeenCalledOnce();
  f.gate.pause();
  await f.nav.settings("enable");
  expect(f.notifications.enable).toHaveBeenCalledOnce();
  await f.gate.wake();
  expect(f.notifications.beforeResume).toHaveBeenCalledOnce();
  expect(f.gate.snapshot()).toMatchObject({ state: "ready", page: { screen: "inbox" } });
  f.gate.dispose();
});
it("rejects arbitrary targets, credentials, encoded separators and paths that normalize outside their owner", () => {
  for (const path of [
    "//external.invalid",
    "/\\\\external.invalid",
    "/agent/../admin",
    "/agent/%2f%2fhost",
    "/agent/notices#secret",
    "/agent?url=https://other.invalid",
    "https://other.invalid",
  ])
    expect(() => workspaceUrl(workspace, path)).toThrow();
  expect(workspaceUrl(workspace, "/settings/mcp-servers#advanced")).toBe(
    workspace.origin + "/settings/mcp-servers#advanced",
  );
  expect(() => workspaceUrl(workspace, "/settings/mcp-servers#other")).toThrow();
  expect(() => workspaceUrl(workspace, "/settings/connections#advanced")).toThrow();
  expect(workspaceUrl(workspace, "/approvals/" + notice.id)).toBe(
    workspace.origin + "/approvals/" + notice.id,
  );
});
it("preserves an explicit local opt-out even if reauthorization cannot reach the server", async () => {
  const f = fixture();
  await f.gate.signIn(who);
  f.identity.refresh.mockRejectedValueOnce(new MobileError("offline"));
  await f.nav.settings("disable");
  expect(f.notifications.disable).toHaveBeenCalledOnce();
  expect(f.gate.snapshot()).toEqual({ state: "offline" });
  f.gate.dispose();
});
