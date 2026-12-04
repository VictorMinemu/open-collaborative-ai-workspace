import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api, errorMessage, setUnauthorizedHandler } from "./api";
import { queryKeys, recheckSessionOnUnauthorized } from "./queries";

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

const SIGN_IN_REQUIRED = { error: { code: "unauthorized", message: "Sign in required" } };
const AUTH_UNAVAILABLE = {
  error: { code: "auth_unavailable", message: "The server could not check your session. Try again." },
};

describe("errorMessage", () => {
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
