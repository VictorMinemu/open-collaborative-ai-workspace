import { NativeHttpReply } from "../../../packages/contracts/src/native-notices";
import { type FirstPartyCall, type FirstPartyReply, MobileError, type Transport } from "./identity";
import { startMobile, type Workspace } from "./startup";

export type Insets = { top: number; bottom: number; left: number; right: number };
export interface NativeBridge {
  readonly appId: string;
  readonly origin: string;
  send(
    id: number,
    url: string,
    method: string,
    cookies: boolean,
    authorization: string,
    body: string,
  ): Promise<unknown>;
  cancel(id: number): void;
  discard(): Promise<void>;
  generation(): Promise<string>;
  insets(): Promise<Insets>;
  reveal(): void;
}

export function physicalScope(
  platform: string,
  variant: string,
  origin: string | undefined,
  installed: Pick<NativeBridge, "origin" | "appId">,
) {
  return startMobile(platform, variant, origin === installed.origin ? origin : undefined, installed.appId);
}

function valid(value: unknown): asserts value {
  if (!value) throw new MobileError("invalid");
}
function encode(workspace: Workspace, call: FirstPartyCall) {
  const { origin } = workspace;
  const { method, cookies, url, headers } = call;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new MobileError("invalid");
  }
  valid(
    target.origin === origin && target.href === url && !target.username && !target.password && !target.hash,
  );
  const path = target.pathname;
  valid(
    url === origin + path + target.search &&
      /^\/[a-z0-9/-]+$/u.test(path) &&
      !path.includes("//") &&
      url.length <= 1024,
  );
  valid(
    headers.origin === origin &&
      headers["x-ocw-client"] === "mobile" &&
      headers.accept === "application/json" &&
      headers["cache-control"] === "no-store",
  );
  valid(
    Object.keys(headers).every((key) =>
      ["origin", "x-ocw-client", "accept", "cache-control", "content-type", "authorization"].includes(key),
    ),
  );
  const authorization = headers.authorization ?? "";
  if (cookies) {
    valid(!authorization && !target.search);
    valid(
      method === "GET"
        ? ["/api/auth/get-session", "/api/auth/token"].includes(path)
        : method === "POST" && ["/api/auth/sign-in/email", "/api/auth/sign-out"].includes(path),
    );
  } else if (path === "/api/v1/native-notices/retire")
    valid(method === "POST" && !authorization && !target.search);
  else valid(path.startsWith("/api/v1/") && /^Bearer [A-Za-z0-9._-]{1,16384}$/u.test(authorization));
  valid(
    method === "GET"
      ? call.body === undefined
      : (method === "PATCH" || method === "POST") &&
          call.body !== undefined &&
          headers["content-type"] === "application/json",
  );
  const body = call.body === undefined ? "" : JSON.stringify(call.body);
  valid(typeof body === "string" && body.length <= 65536);
  return { authorization, body };
}

// A remount can create another JS client while the same native module is
// finishing a call. Never recycle IDs in a runtime, even across clients.
let lastRequestId = 0;

// The native clients receive no arbitrary headers. They pin requests to their
// compiled origin and disable retries, redirects, caching and shared cookies.
export function bridgeTransport(workspace: Workspace, native: NativeBridge): Transport {
  valid(native.appId === workspace.appId && native.origin === workspace.origin);
  const pending = new Map<number, () => void>();
  return {
    async exchange(call, signal): Promise<FirstPartyReply> {
      const { authorization, body } = encode(workspace, call);
      if (signal.aborted) throw new MobileError("cancelled");
      valid(lastRequestId < 2147483647);
      const id = ++lastRequestId;
      return new Promise((resolve, reject) => {
        function finish() {
          if (!pending.delete(id)) return false;
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          return true;
        }
        function abort(code: "cancelled" | "offline") {
          if (!finish()) return;
          reject(new MobileError(code));
          try {
            native.cancel(id);
          } catch {
            // A rejected promise can no longer publish, including after a late native cancellation.
          }
        }
        // A failed send can mean the native client already owns this ID.
        // Only an explicit interruption or timeout may cancel a running call.
        function unavailable() {
          if (finish()) reject(new MobileError("offline"));
        }
        const cancel = () => abort("cancelled");
        const timer = setTimeout(() => abort("offline"), 25000);
        pending.set(id, cancel);
        signal.addEventListener("abort", cancel, { once: true });
        let reply: ReturnType<NativeBridge["send"]>;
        try {
          reply = native.send(id, call.url, call.method, call.cookies, authorization, body);
        } catch {
          unavailable();
          return;
        }
        void Promise.resolve(reply).then((value) => {
          if (!finish()) return;
          try {
            const { status, body: payload } = NativeHttpReply.parse(value);
            const result: unknown = status >= 400 || status === 204 ? null : JSON.parse(payload);
            resolve({ status, url: call.url, body: result });
          } catch {
            reject(new MobileError("invalid"));
          }
        }, unavailable);
      });
    },
    async discard() {
      for (const cancel of pending.values()) cancel();
      await native.discard();
    },
  };
}
