import { Id } from "../../../packages/contracts/src/common";
import {
  MeResponse,
  MobileAccess,
  MobileSession,
  SignInRequest,
} from "../../../packages/contracts/src/identity";
import { NativeRetirement } from "../../../packages/contracts/src/native-notices";
import { startMobile, type Workspace } from "./startup";

type Method = "GET" | "POST" | "PATCH";
export type FirstPartyCall = {
  method: Method;
  url: string;
  headers: Record<string, string>;
  cookies: boolean;
  body?: unknown;
};
export type FirstPartyReply = { status: number; url: string; body: unknown };
export interface Transport {
  /** Native adapters own an ephemeral cookie jar and reject redirection before sending a second request. */
  exchange(call: FirstPartyCall, signal: AbortSignal): Promise<FirstPartyReply>;
  discard(): void | Promise<void>;
}
export type Principal = Readonly<{ userId: string; organizationId: string; sessionId: string }>;
export type Request = (method: Method, path: string, body?: unknown) => Promise<unknown>;
export type Access = Readonly<{ owner: Principal; expiresAt: number; request: Request }>;
export type Identity = ReturnType<typeof createIdentity>;
export type Failure =
  | "offline"
  | "expired"
  | "denied"
  | "missing"
  | "changed"
  | "cancelled"
  | "invalid"
  | "busy";
export class MobileError extends Error {
  constructor(readonly code: Failure) {
    super("Workspace request unavailable");
  }
}
export const reason = (error: unknown): Failure => (error instanceof MobileError ? error.code : "offline");
export function sameOwner(a: Principal, b: Principal) {
  return a.userId === b.userId && a.organizationId === b.organizationId && a.sessionId === b.sessionId;
}

function allowed(method: Method, path: string) {
  if (method === "GET" && ["/approvals-inbox", "/me/notices/count", "/me/native-notices"].includes(path))
    return true;
  if (
    method === "GET" &&
    /^\/me\/notices(?:\?tab=(?:open|snoozed|done)(?:&cursor=[A-Za-z0-9_.~-]{1,200})?)?$/u.test(path)
  )
    return true;
  if (method === "POST" && /^\/me\/native-notices\/(?:register|rotate|status|revoke)$/u.test(path))
    return true;
  const m = /^\/(approvals|cards|me\/notices)\/([a-f0-9-]+)(\/decision|\/answer)?$/u.exec(path);
  if (!m || !Id.safeParse(m[2]).success) return false;
  if (!m[3]) return method === "GET" || (method === "PATCH" && m[1] === "me/notices");
  return method === "POST" && (m[1] === "cards" || (m[1] === "approvals" && m[3] === "/decision"));
}

export function createIdentity(workspace: Workspace, transport: Transport) {
  const { platform, environment, origin, appId } = workspace;
  if (startMobile(platform, environment, origin, appId).screen !== "signed-out")
    throw new MobileError("invalid");
  let serial = 0;
  function deadline(stamp: number, signal: AbortSignal) {
    if (signal.aborted) throw new MobileError("cancelled");
    if (stamp !== serial) throw new MobileError("expired");
  }
  async function exchange(method: Method, path: string, signal: AbortSignal, body?: unknown, token?: string) {
    if (signal.aborted) throw new MobileError("cancelled");
    const headers: Record<string, string> = {
      origin,
      "x-ocw-client": "mobile",
      accept: "application/json",
      "cache-control": "no-store",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = "Bearer " + token;
    const url = origin + path;
    let response: FirstPartyReply;
    try {
      response = await transport.exchange(
        { method, url, headers, cookies: path.startsWith("/api/auth/"), body },
        signal,
      );
    } catch {
      throw new MobileError(signal.aborted ? "cancelled" : "offline");
    }
    if (signal.aborted) throw new MobileError("cancelled");
    const { status } = response;
    if (response.url !== url || !Number.isInteger(status) || status < 200 || (status >= 300 && status < 400))
      throw new MobileError("invalid");
    if (status === 401) throw new MobileError("expired");
    if (status === 403) throw new MobileError("denied");
    if (status === 404 || status === 410) throw new MobileError("missing");
    if (status === 409 || status === 412) throw new MobileError("changed");
    if (status === 429) throw new MobileError("busy");
    if (status >= 400) throw new MobileError(status >= 500 ? "offline" : "invalid");
    return response.body;
  }
  async function authorize(stamp: number, signal: AbortSignal, expected?: Principal): Promise<Access> {
    deadline(stamp, signal);
    const live = MobileSession.safeParse(await exchange("GET", "/api/auth/get-session", signal));
    deadline(stamp, signal);
    if (!live.success || Date.parse(live.data.session.expiresAt) <= Date.now())
      throw new MobileError("expired");
    const jwt = MobileAccess.safeParse(await exchange("GET", "/api/auth/token", signal));
    deadline(stamp, signal);
    if (!jwt.success) throw new MobileError("expired");
    const me = MeResponse.safeParse(await exchange("GET", "/api/v1/me", signal, undefined, jwt.data.token));
    deadline(stamp, signal);
    if (!me.success || me.data.user.id !== live.data.user.id || me.data.sessionId !== live.data.session.id)
      throw new MobileError("expired");
    const owner = Object.freeze({
      userId: me.data.user.id,
      organizationId: me.data.organization.id,
      sessionId: me.data.sessionId,
    });
    if (expected && !sameOwner(expected, owner)) throw new MobileError("expired");
    // Local leases deliberately end well before the ten-minute access token.
    const expiresAt = Math.min(Date.parse(live.data.session.expiresAt), Date.now() + 5 * 60_000);
    const request: Request = async (method, route, body) => {
      deadline(stamp, signal);
      if (Date.now() >= expiresAt) throw new MobileError("expired");
      if (!allowed(method, route) || (method === "GET" && body !== undefined))
        throw new MobileError("invalid");
      const value = await exchange(method, "/api/v1" + route, signal, body, jwt.data.token);
      deadline(stamp, signal);
      if (Date.now() >= expiresAt) throw new MobileError("expired");
      return value;
    };
    return { owner, expiresAt, request };
  }
  async function discard() {
    serial++;
    await transport.discard();
  }
  return {
    async signIn(input: SignInRequest, signal: AbortSignal) {
      const checked = SignInRequest.safeParse(input);
      if (!checked.success) throw new MobileError("invalid");
      const stamp = ++serial;
      try {
        await transport.discard();
        deadline(stamp, signal);
        await exchange("POST", "/api/auth/sign-in/email", signal, checked.data);
        return await authorize(stamp, signal);
      } catch (error) {
        if (stamp === serial) await discard();
        throw new MobileError(reason(error));
      }
    },
    refresh: (owner: Principal, signal: AbortSignal) => authorize(++serial, signal, owner),
    invalidate() {
      serial++;
    },
    async signOut() {
      const stamp = ++serial;
      try {
        await exchange("POST", "/api/auth/sign-out", new AbortController().signal, {});
        return true;
      } catch {
        return false;
      } finally {
        if (stamp === serial) await discard();
      }
    },
    async retire(proof: NativeRetirement, signal: AbortSignal) {
      const checked = NativeRetirement.safeParse(proof);
      if (!checked.success) throw new MobileError("invalid");
      await exchange("POST", "/api/v1/native-notices/retire", signal, checked.data);
    },
    discard,
  };
}
