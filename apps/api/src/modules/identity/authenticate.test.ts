import { APIError } from "better-auth/api";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../lib/errors";
import type { Auth } from "./auth";
import { createAuthenticator } from "./authenticate";

const TOKEN = "s3cr3t-session-token.signature";
const headers = { cookie: `ocw.session_token=${TOKEN}` };

/**
 * Only better-auth's `getSession` is faked here: every case below is decided before the membership lookup, so the
 * database handle is never touched (the lookup itself is covered against real PostgreSQL in authenticate.int.test.ts).
 */
function authenticatorWith(getSession: () => Promise<unknown>) {
  const auth = { api: { getSession } } as unknown as Auth;
  const untouched = new Proxy({} as NodePgDatabase, {
    get: () => {
      throw new Error("the membership lookup must not run");
    },
  });
  return createAuthenticator(auth, untouched, async () => null);
}

function request() {
  const warn = vi.fn();
  const req = { headers, log: { warn } } as unknown as FastifyRequest;
  return { req, warn };
}

const caught = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );

describe("cookie session check: only a missing or ended session is 'Sign in required'", () => {
  it("no session (better-auth answers null) → null, and requireUser answers 401", async () => {
    const authn = authenticatorWith(async () => null);
    await expect(authn.authenticate(headers)).resolves.toBeNull();
    const err = await caught(authn.requireUser(request().req, {} as FastifyReply));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ statusCode: 401, code: "unauthorized" });
  });

  it("better-auth's own 401 (the session vanished while it was refreshed) → null, still a 401", async () => {
    const authn = authenticatorWith(async () => {
      throw APIError.from("UNAUTHORIZED", {
        code: "FAILED_TO_GET_SESSION",
        message: "Failed to get session",
      });
    });
    await expect(authn.authenticate(headers)).resolves.toBeNull();
    const err = await caught(authn.requireUser(request().req, {} as FastifyReply));
    expect(err).toMatchObject({ statusCode: 401, code: "unauthorized" });
  });

  it("better-auth's 500 (its database read failed) → 503 auth_unavailable, never a 401", async () => {
    const authn = authenticatorWith(async () => {
      throw APIError.from("INTERNAL_SERVER_ERROR", {
        code: "FAILED_TO_GET_SESSION",
        message: "Failed to get session",
      });
    });
    const err = await caught(authn.authenticate(headers));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      statusCode: 503,
      code: "auth_unavailable",
      message: "The server could not check your session. Try again.",
    });
  });

  it("any other failure (pool timeout, dropped connection) → 503 auth_unavailable", async () => {
    const authn = authenticatorWith(async () => {
      throw new Error("timeout exceeded when trying to connect");
    });
    const err = await caught(authn.authenticate(headers));
    expect(err).toMatchObject({ statusCode: 503, code: "auth_unavailable" });
  });

  it("requireUser logs the failure with its class only: no cookie, no token, no driver message", async () => {
    const authn = authenticatorWith(async () => {
      throw new Error(`connection to server failed for ${TOKEN}`);
    });
    const { req, warn } = request();
    const err = await caught(authn.requireUser(req, {} as FastifyReply));
    expect(err).toMatchObject({ statusCode: 503, code: "auth_unavailable" });
    expect(req.auth).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain("auth_unavailable");
    expect(logged).toContain('"stage":"session"');
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain("connection to server failed");
    expect(logged).not.toContain("cookie");
  });
});
