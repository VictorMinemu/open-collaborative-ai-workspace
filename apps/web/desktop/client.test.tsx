import { randomUUID } from "node:crypto";
import { type WorkspaceReply, WorkspaceRequest } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type * as Queries from "@/lib/queries";
import { installedRequest, WorkspaceLogin } from "./client";

vi.mock("next/navigation", () => import("./navigation"));
vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof Queries>()),
  useSetupStatus: () => ({ data: { setupComplete: true }, isPending: false }),
  useMe: () => ({ data: undefined, error: null }),
  useSignIn: () => ({ isPending: false }),
}));

describe("shared installed login", () => {
  it("renders the same auth controls and brand in the client shell", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceLogin
        config={{ apiUrl: "ocw-app://workspace", wsUrl: "ocw-app://workspace/ws" }}
        router={{ replace: vi.fn() }}
      />,
    );
    expect(markup).toContain("Open Collaborative AI Workspace");
    expect(markup).toContain('data-testid="login-form"');
    expect(markup).toContain('autoComplete="current-password"');
    expect(markup).toContain('data-testid="forgot-password"');
    expect(markup).toContain("Welcome back");
    expect(markup).not.toMatch(/<iframe|<base|src="https?:|action="https?:/i);
  });
});

it("keeps the theme bootstrap inert on the installed origin and available to web SSR", () => {
  function scripts(apiUrl: string) {
    const markup = renderToStaticMarkup(
      <WorkspaceLogin config={{ apiUrl, wsUrl: apiUrl + "/ws" }} router={{ replace: vi.fn() }} />,
    );
    return [...markup.matchAll(/<script\b([^>]*)>/gi)].map((match) => match[1] ?? "");
  }
  const local = scripts("ocw-app://workspace");
  expect(local.length).toBe(1);
  expect(
    local.every(
      (tag) =>
        tag.includes('id="ocw-installed-theme"') &&
        tag.includes('type="text/plain"') &&
        !tag.includes("src="),
    ),
  ).toBe(true);
  const web = scripts("https://api.example.test");
  expect(web.length).toBe(1);
  expect(web.every((tag) => !tag.includes("ocw-installed-theme") && !tag.includes("text/plain"))).toBe(true);
});

describe("installed member actions", () => {
  const viewer = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
  const origin = { messageId: randomUUID(), generation: randomUUID(), revision: "c".repeat(64), version: 2 };
  it.each([
    `/api/v1/work-admissions/${randomUUID()}`,
    `/api/v1/work-admissions/by-operation/${randomUUID()}`,
    `/api/v1/account-pool/preview?deviceId=${randomUUID()}`,
  ])("isolates private operations from detached or stale viewers across the IPC wait (%#)", async (path) => {
    const request = WorkspaceRequest.parse({ path, method: "GET", viewer });
    const pending = Promise.withResolvers<WorkspaceReply>();
    const issue = vi.fn(() => pending.promise);
    let live = true;
    const current = () => live;
    const denied = { status: 403, data: null };
    for (const other of [
      undefined,
      { ...viewer, userId: randomUUID() },
      { ...viewer, organizationId: randomUUID() },
      { ...viewer, sessionId: randomUUID() },
    ])
      expect(await installedRequest(issue, other, false, current, request)).toEqual(denied);
    expect(await installedRequest(issue, viewer, true, current, request)).toEqual(denied);
    expect(issue).not.toHaveBeenCalled();
    const answer = installedRequest(issue, viewer, false, current, request);
    expect(issue).toHaveBeenCalledOnce();
    live = false;
    pending.resolve({ status: 200, data: { requestId: randomUUID() } });
    expect(await answer).toEqual(denied);
  });

  it("keeps card navigation inside the exact installed Work Zone route", async () => {
    const sessionId = randomUUID();
    const open = WorkspaceRequest.parse({
      path: "/api/v1/work-sessions/origins/" + origin.messageId + "/open",
      method: "POST",
      viewer,
      contentType: "application/json",
      body: { origin },
    });
    const send = (target: string) =>
      installedRequest(
        async () => ({ status: 200, data: { sessionId, target } }),
        viewer,
        false,
        () => true,
        open,
      );
    const route = "/work-zone/" + sessionId;
    expect(await send(route)).toEqual({ status: 200, data: { sessionId, target: route } });
    for (const target of [
      "/work-zone/" + randomUUID(),
      route + "?token=x",
      "//other.test",
      "ocw-app://workspace" + route,
    ])
      expect(await send(target)).toEqual({ status: 502, data: null });
  });

  it("keeps ordinary chat reads working in the signed-in child window", async () => {
    const call = WorkspaceRequest.parse({ method: "GET", path: "/api/v1/channels", viewer });
    const reply = { status: 200, data: { channels: [] } };
    expect(
      await installedRequest(
        async () => reply,
        viewer,
        true,
        () => true,
        call,
      ),
    ).toBe(reply);
  });
});
