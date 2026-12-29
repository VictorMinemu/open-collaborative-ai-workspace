import type { WorkspaceBridge, WorkspaceReply } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  api,
  errorMessage,
  isUnavailable,
  retryInstalledQuery,
  SERVER_UNAVAILABLE_TEXT,
  setUnauthorizedHandler,
} from "./api";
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

describe("an answer that is not the API's (a deploy)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const page = (status: number, body = "<html>Bad gateway</html>") =>
    vi.fn(async () => new Response(body, { status, headers: { "content-type": "text/html" } }));

  it("is `unavailable` with words a person understands, never `Request failed`", async () => {
    for (const status of [502, 503, 504, 404]) {
      vi.stubGlobal("fetch", page(status));
      const err = await api.post("/api/v1/conversations/c1/messages", { body: {} }).catch((e: unknown) => e);
      expect(isUnavailable(err)).toBe(true);
      expect(errorMessage(err)).toBe(SERVER_UNAVAILABLE_TEXT);
    }
    vi.stubGlobal("fetch", page(502, ""));
    expect(isUnavailable(await api.get("/api/v1/channels").catch((e: unknown) => e))).toBe(true);
  });

  it("a refusal with one of the API's codes, 5xx included, is an answer", async () => {
    vi.stubGlobal("fetch", reply(503, { error: { code: "storage_unavailable", message: "No storage" } }));
    const err = await api.post("/api/v1/x", { body: {} }).catch((e: unknown) => e);
    expect(isUnavailable(err)).toBe(false);
    expect(errorMessage(err)).toBe("No storage");
    vi.stubGlobal("fetch", reply(404, { error: { code: "not_found", message: "Gone" } }));
    expect(isUnavailable(await api.get("/api/v1/x").catch((e: unknown) => e))).toBe(false);
  });

  it("gives up on a call that hangs, in the body too, as a network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      })),
    );
    expect(await api.get("/api/v1/x").catch((e: unknown) => e)).toMatchObject({ status: 0 });
    const never = new Promise<never>(() => {});
    vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
      apiUrl: "ocw-app://workspace",
      wsUrl: "ocw-app://workspace/ws",
      workspace: { request: () => never, socket: vi.fn(), subscribe: vi.fn() },
    });
    const err = await api
      .post("/api/auth/sign-out", { body: {}, signal: AbortSignal.timeout(5) })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0, code: "network_error" });
    vi.restoreAllMocks();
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
    // ADR-0116: only denylisted or malformed paths are unavailable now.
    const operation = await api.post("/api/v1/devices/pairings/lookup").catch((err: unknown) => err);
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

describe("installed generic member requests (ADR-0116)", () => {
  const viewer = {
    userId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    organizationId: crypto.randomUUID(),
  };
  function installed() {
    const request = vi.fn<WorkspaceBridge["request"]>();
    const workspace: WorkspaceBridge = { request, socket: vi.fn(), subscribe: vi.fn(), viewer };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
      apiUrl: "ocw-app://workspace",
      wsUrl: "ocw-app://workspace/ws",
      workspace,
    });
    return { request, fetch };
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("sends an untyped member write as one bridge request with the viewer", async () => {
    const { request, fetch } = installed();
    const body = { name: "Docs", url: "https://mcp.example.test" };
    request.mockResolvedValueOnce({ status: 201, data: { id: "x" } });
    await expect(api.post("/api/v1/mcp-servers", { body })).resolves.toEqual({ id: "x" });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: "POST",
      path: "/api/v1/mcp-servers",
      viewer,
      contentType: "application/json",
      body,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("still refuses denylisted paths without calling the bridge", async () => {
    const { request } = installed();
    for (const path of ["/api/v1/devices/enrollments", "/api/v1/runtime/version", "/api/v1/hooks/x"])
      await expect(api.post(path, { body: {} })).rejects.toMatchObject({
        status: 405,
        code: "unsupported_workspace_operation",
      });
    expect(request).not.toHaveBeenCalled();
  });
  it("turns a forwarded error into the same ApiRequestError as the web", async () => {
    const { request } = installed();
    request.mockResolvedValueOnce({
      status: 403,
      data: { error: { code: "forbidden", message: "You can't change this server." } },
    });
    await expect(api.patch(`/api/v1/mcp-servers/${crypto.randomUUID()}`, { body: {} })).rejects.toMatchObject(
      {
        status: 403,
        code: "forbidden",
        message: "You can't change this server.",
      },
    );
  });
  it("resolves a 204 to null", async () => {
    const { request } = installed();
    request.mockResolvedValueOnce({ status: 204, data: null });
    await expect(api.del(`/api/v1/mcp-servers/${crypto.randomUUID()}`)).resolves.toBeNull();
  });
  it("sends a fixed raw upload through the byte transfer with its exact type, never as JSON", async () => {
    const { request, fetch } = installed();
    const path = "/api/v1/me/dictation?durationMs=1200";
    request
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({ status: 200, data: { text: "Hola" } });
    const audio = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm;codecs=opus" });
    await expect(api.postRaw(path, { body: audio, contentType: audio.type })).resolves.toEqual({
      text: "Hola",
    });
    const steps = request.mock.calls.map(([input]) => input);
    expect(steps.every((step) => step.path === "/workspace/transfer" && "viewer" in step)).toBe(true);
    const [open, write, finish] = steps.map((step) => (step as { body: Record<string, unknown> }).body);
    expect(open).toMatchObject({ op: "open", method: "POST", path, size: 3, contentType: "audio/webm" });
    expect(write).toMatchObject({ op: "write", bytes: "AQID", id: open?.id });
    expect(finish).toEqual({ op: "finish", id: open?.id });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("forwards a raw upload's API error and refuses raw bodies on other routes", async () => {
    const { request } = installed();
    request
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({
        status: 429,
        data: { error: { code: "dictation_cap", message: "Limit reached." } },
      });
    await expect(
      api.postRaw("/api/v1/me/dictation?durationMs=5", {
        body: new Blob([new Uint8Array([1])]),
        contentType: "audio/wav",
      }),
    ).rejects.toMatchObject({ status: 429, code: "dictation_cap", message: "Limit reached." });
    request.mockClear();
    for (const [path, contentType] of [
      ["/api/v1/mcp-servers", "application/octet-stream"],
      ["/api/v1/me/dictation?durationMs=5", "video/webm"],
    ] as const)
      await expect(
        api.postRaw(path, { body: new Blob([new Uint8Array([1])]), contentType }),
      ).rejects.toBeInstanceOf(ApiRequestError);
    expect(request).not.toHaveBeenCalled();
  });
});
