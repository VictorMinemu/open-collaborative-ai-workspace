import type { WorkspaceBridge, WorkspaceReply } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api, errorMessage, retryInstalledQuery, setUnauthorizedHandler } from "./api";
import * as config from "./config";
import { queryKeys, recheckSessionOnUnauthorized } from "./queries";

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

const SIGN_IN_REQUIRED = { error: { code: "unauthorized", message: "Sign in required" } };
const AUTH_UNAVAILABLE = {
  error: { code: "auth_unavailable", message: "The server could not check your session. Try again." },
};

describe("errorMessage", () => {
  it("leaves ordinary API errors and hidden Work Sessions unchanged", async () => {
    const denialId = crypto.randomUUID();
    const path = `/api/v1/work-sessions/${crypto.randomUUID()}/prompts`;
    try {
      for (const [url, status, id] of [
        [path, 404, denialId],
        [path, 403, "invalid"],
        ["/api/v1/projects", 403, denialId],
      ] as const) {
        vi.stubGlobal(
          "fetch",
          reply(status, {
            error: { code: "original", message: "Original text", denialId: id, details: { value: 1 } },
          }),
        );
        await expect(api.post(url, { body: {} })).rejects.toMatchObject({
          status,
          message: "Original text",
          details: { value: 1 },
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("a session that could not be checked (503 auth_unavailable) reads as a retryable message", () => {
    expect(errorMessage(new ApiRequestError(503, "auth_unavailable", "anything"))).toBe(
      "The server could not check your session. Try again.",
    );
  });
});

describe("a 401 from any REST call re-checks the session", () => {
  let onUnauthorized: ReturnType<typeof vi.fn<() => void>>;
  let release: () => void;

  beforeEach(() => {
    onUnauthorized = vi.fn<() => void>();
    release = setUnauthorizedHandler(onUnauthorized);
  });
  afterEach(() => {
    release();
    vi.unstubAllGlobals();
  });

  it("a 401 on a resource route calls the handler and still rejects with the 401", async () => {
    vi.stubGlobal("fetch", reply(401, SIGN_IN_REQUIRED));
    await expect(api.post("/api/v1/conversations/c1/attachments", { body: {} })).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("a 503 auth_unavailable never does: the person is still signed in", async () => {
    vi.stubGlobal("fetch", reply(503, AUTH_UNAVAILABLE));
    await expect(api.post("/api/v1/conversations/c1/attachments", { body: {} })).rejects.toMatchObject({
      status: 503,
      code: "auth_unavailable",
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("/me itself and better-auth's routes (a wrong password is a 401) never do", async () => {
    vi.stubGlobal("fetch", reply(401, SIGN_IN_REQUIRED));
    await expect(api.get("/api/v1/me")).rejects.toMatchObject({ status: 401 });
    await expect(api.post("/api/auth/sign-in/email", { body: {} })).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("a released handler is no longer called", async () => {
    release();
    vi.stubGlobal("fetch", reply(401, SIGN_IN_REQUIRED));
    await expect(api.get("/api/v1/channels")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("recheckSessionOnUnauthorized (the app's wiring)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a 401 re-fetches /me, whose 401 sends the person to sign in through the app's guard", async () => {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const release = recheckSessionOnUnauthorized(qc);
    try {
      vi.stubGlobal("fetch", reply(401, SIGN_IN_REQUIRED));
      await expect(api.post("/api/v1/attachments/a1/complete")).rejects.toMatchObject({ status: 401 });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me }, { cancelRefetch: false });
    } finally {
      release();
    }
  });
});

describe("installed workspace API", () => {
  const unsupported = { status: 405, code: "unsupported_workspace_operation", isNetwork: false };
  const invalidRequest = { status: 400, code: "invalid_workspace_request", isNetwork: false };
  function installed(apiUrl = "ocw-app://workspace") {
    const request = vi.fn<WorkspaceBridge["request"]>();
    const workspace: WorkspaceBridge = { request, socket: vi.fn(), subscribe: vi.fn() };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
      apiUrl,
      wsUrl: "ocw-app://workspace/ws",
      workspace,
    });
    return { request, fetch };
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("sends only reviewed JSON operations to the authenticated bridge and preserves /me status", async () => {
    const { request, fetch } = installed();
    const body = { email: "login@example.test", password: crypto.randomUUID() };
    request
      .mockResolvedValueOnce({ status: 200, data: { ok: true } })
      .mockResolvedValueOnce({ status: 401, data: null });
    await expect(api.post("/api/auth/sign-in/email", { body })).resolves.toEqual({ ok: true });
    await expect(api.get("/api/v1/me")).rejects.toMatchObject({ status: 401 });
    expect(request.mock.calls.map(([input]) => [input.method, input.path])).toEqual([
      ["POST", "/api/auth/sign-in/email"],
      ["GET", "/api/v1/me"],
    ]);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ contentType: "application/json" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("attaches the current viewer only to reviewed member requests", async () => {
    const { request, fetch } = installed();
    const viewer = {
      userId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      organizationId: crypto.randomUUID(),
    };
    const path = "/api/v1/work-sessions";
    await expect(api.get(path)).rejects.toMatchObject(invalidRequest);
    Object.assign(config.getRuntimeConfig().workspace!, { viewer });
    request
      .mockResolvedValueOnce({ status: 200, data: { sessions: [] } })
      .mockResolvedValueOnce({ status: 401, data: null });
    expect(await api.get(path)).toEqual({ sessions: [] });
    await expect(api.get("/api/v1/me")).rejects.toMatchObject({ status: 401 });
    expect(request.mock.calls.map(([input]) => input)).toEqual([
      { method: "GET", path, viewer },
      { method: "GET", path: "/api/v1/me" },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects credential routes, alternate destinations, raw bodies and callbacks without any fallback fetch", async () => {
    const { request, fetch } = installed();
    for (const path of [
      "/api/auth/token",
      "/api/auth/get-session",
      "//other.invalid/login",
      "/api/v1/me?redirect",
      "https://other.invalid/api/v1/me",
    ]) {
      await expect(api.get(path)).rejects.toMatchObject(unsupported);
    }
    await expect(
      api.postRaw("/api/auth/sign-in/email", {
        body: new Blob(["ignored"]),
        contentType: "application/json",
      }),
    ).rejects.toMatchObject(unsupported);
    await expect(
      api.post("/api/auth/sign-in/email", {
        body: {
          email: "login@example.test",
          password: crypto.randomUUID(),
          callbackURL: "https://other.invalid",
        },
      }),
    ).rejects.toMatchObject(invalidRequest);
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("never turns a detached or misconfigured local bridge into a network request", async () => {
    const { request, fetch } = installed("https://other.invalid");
    await expect(api.get("/api/v1/me")).rejects.toMatchObject(invalidRequest);
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("distinguishes unsupported operations and invalid JSON before dispatch, without retrying", async () => {
    const { request, fetch } = installed();
    const viewer = {
      userId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      organizationId: crypto.randomUUID(),
    };
    Object.assign(config.getRuntimeConfig().workspace!, { viewer });
    const session = `/api/v1/work-sessions/${crypto.randomUUID()}`;
    const operation = await api.get(`${session}/unavailable`).catch((err: unknown) => err);
    expect(operation).toMatchObject(unsupported);
    expect(errorMessage(operation)).toBe("This action isn't available in the desktop app.");
    expect(retryInstalledQuery(0, operation)).toBe(false);
    for (const body of [{ title: "" }, { title: "Notes", extra: true }, { title: 1n }]) {
      const invalid = await api.patch(session, { body }).catch((err: unknown) => err);
      expect(invalid).toMatchObject(invalidRequest);
      expect(errorMessage(invalid)).toBe("The desktop app couldn't prepare this request.");
      expect(retryInstalledQuery(0, invalid)).toBe(false);
    }
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps connection recovery for actual bridge failures", async () => {
    const { request, fetch } = installed();
    request.mockRejectedValueOnce(new Error("Bridge unavailable"));
    const offline = await api.get("/api/v1/me").catch((err: unknown) => err);
    expect(offline).toMatchObject({ status: 0, code: "network_error", isNetwork: true });
    expect(errorMessage(offline)).toContain("Can't reach the server");
    expect(retryInstalledQuery(0, offline)).toBe(true);
    expect(retryInstalledQuery(3, offline)).toBe(false);
    expect(request).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("drops aborted reads before dispatch and after a late bridge reply", async () => {
    const { request, fetch } = installed();
    const abort = new AbortController();
    const pending = Promise.withResolvers<WorkspaceReply>();
    request.mockReturnValueOnce(pending.promise);
    const call = api.get("/api/v1/setup/status", { signal: abort.signal });
    abort.abort();
    pending.resolve({ status: 200, data: { setupComplete: true } });
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    await expect(api.get("/api/v1/me", { signal: abort.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(request).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
});
