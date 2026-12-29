// One-shot loopback listener for a connector sign-in started in the installed workspace (ADR-0116).
//
// The provider sends the consenting browser to the API's callback, which parks the authorization code and redirects
// (303) to http://127.0.0.1:<port>/ocw/connector/<flowToken>?release=<one-time release>. Only a browser on THIS
// machine reaches this listener, so only the machine that started the flow gets the release the API requires before
// it redeems the code. A victim who consents to someone else's flow on another machine reaches their own 127.0.0.1,
// where nothing holds this flow token.
//
// Like the ChatGPT loopback (chatgpt-loopback.ts), it is a SCOPED exception to "no listening TCP port" (that rule is
// about the Local Runtime daemon): it lives in the desktop MAIN process only while a sign-in is pending, and:
//   - binds 127.0.0.1 only, on a random port (never 0.0.0.0 or ::);
//   - accepts exactly one GET whose Host is the loopback address, whose path carries this flow's token and whose only
//     query parameter is a well-formed release; everything else is 404 and the listener keeps waiting;
//   - answers a fixed page, hands the release to the awaiting renderer once, then closes;
//   - closes after 10 minutes (the API flow's lifetime), on cancel, or when a newer sign-in starts;
//   - never reads a cookie or other header besides Host, and never logs the URL or the release.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectorLoopbackCommand, type ConnectorLoopbackResult } from "@ocw/contracts";

export const CONNECTOR_LOOPBACK_HOST = "127.0.0.1";
export const CONNECTOR_LOOPBACK_PATH = "/ocw/connector";
export const CONNECTOR_LOOPBACK_TIMEOUT_MS = 10 * 60_000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/u;

interface PendingFlow {
  token: string;
  server: Server;
  port: number;
  timer: NodeJS.Timeout;
  /** Set once the flow ended; the first await after it gets it. */
  result: ConnectorLoopbackResult | null;
  waiters: Array<(r: ConnectorLoopbackResult) => void>;
  /** The one accepted request arrived; every later one is refused. */
  claimed: boolean;
  /** The release was handed to an await already. */
  delivered: boolean;
}

let pending: PendingFlow | null = null;
/** A flow that received its release before anyone awaited it (one at a time, like `pending`). */
let received: PendingFlow | null = null;

const DONE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tandem</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;color:#18181b;background:#fafafa}
main{max-width:22rem;padding:1.5rem;text-align:center}p{margin:0}
@media (prefers-color-scheme:dark){body{color:#fafafa;background:#0f0f12}}</style></head>
<body><main><p>Done. Return to Tandem.</p></main></body></html>
`;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

function finish(flow: PendingFlow, result: ConnectorLoopbackResult): void {
  if (flow.result) return;
  flow.result = result;
  clearTimeout(flow.timer);
  flow.server.close();
  flow.server.closeAllConnections();
  if (pending === flow) pending = null;
  const waiters = flow.waiters.splice(0);
  if (waiters.length) {
    flow.delivered = true;
    for (const w of waiters) w(result);
  } else if (result.ok) received = flow;
}

/** The release of a request for this flow, or null when the request is anything else. */
function releaseOf(flow: PendingFlow, req: IncomingMessage): string | null {
  // Only the Host header is read (DNS-rebinding guard); cookies and every other header are ignored.
  const expectedHost = `${CONNECTOR_LOOPBACK_HOST}:${flow.port}`;
  if (flow.claimed || flow.result || req.method !== "GET" || req.headers.host !== expectedHost) return null;
  let url: URL;
  try {
    url = new URL(req.url ?? "/", `http://${expectedHost}`);
  } catch {
    return null;
  }
  if (url.pathname !== `${CONNECTOR_LOOPBACK_PATH}/${flow.token}`) return null;
  const keys = [...url.searchParams.keys()];
  const release = url.searchParams.get("release");
  if (keys.length !== 1 || keys[0] !== "release" || !release || !TOKEN_RE.test(release)) return null;
  return release;
}

function handler(flow: PendingFlow) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const release = releaseOf(flow, req);
    if (!release) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      connection: "close",
      ...SECURITY_HEADERS,
    });
    // The flow takes no second request; the page is flushed before the sockets close.
    flow.claimed = true;
    flow.server.close();
    res.end(DONE_PAGE, () => finish(flow, { ok: true, release }));
  };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: CONNECTOR_LOOPBACK_HOST, port: 0, exclusive: true });
  });
}

/**
 * Starts listening for one release on 127.0.0.1 (a random port) and returns the port and flow token the start request
 * carries. A previous pending flow is cancelled first. `active` is the caller's liveness check (the window still
 * belongs to the signed-in member).
 */
export async function prepareConnectorLoopback(
  opts: { active?: () => boolean; timeoutMs?: number } = {},
): Promise<{ port: number; flowToken: string }> {
  if (opts.active && !opts.active()) throw new Error("Workspace changed");
  if (pending) finish(pending, { ok: false, reason: "cancelled" });
  received = null;
  const server = createServer();
  server.maxHeadersCount = 50;
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  const port = await listen(server);
  if ((opts.active && !opts.active()) || port < 1024) {
    server.close();
    throw new Error("Workspace changed");
  }
  const flow: PendingFlow = {
    token: randomBytes(32).toString("base64url"),
    server,
    port,
    timer: setTimeout(
      () => finish(flow, { ok: false, reason: "timeout" }),
      opts.timeoutMs ?? CONNECTOR_LOOPBACK_TIMEOUT_MS,
    ),
    result: null,
    waiters: [],
    claimed: false,
    delivered: false,
  };
  flow.timer.unref?.();
  server.on("request", handler(flow));
  // A late `prepare` may already have replaced us while we were binding.
  if (pending) finish(pending, { ok: false, reason: "cancelled" });
  pending = flow;
  return { port, flowToken: flow.token };
}

/**
 * Resolves with the release once the browser reaches the listener, or on timeout or cancel. The release is handed
 * over once: any later await, and an await for an unknown token, answers `cancelled`.
 */
export function awaitConnectorRelease(flowToken: string): Promise<ConnectorLoopbackResult> {
  const cancelled: ConnectorLoopbackResult = { ok: false, reason: "cancelled" };
  if (received && received.token === flowToken && !received.delivered && received.result) {
    const flow = received;
    received = null;
    flow.delivered = true;
    return Promise.resolve(flow.result as ConnectorLoopbackResult);
  }
  const flow = pending;
  if (!flow || flow.token !== flowToken || flow.waiters.length || flow.delivered)
    return Promise.resolve(cancelled);
  return new Promise((resolve) => flow.waiters.push(resolve));
}

/** Ends the pending flow with that token (`cancelled`) and frees its port; unknown tokens are ignored. */
export function cancelConnectorLoopback(flowToken: string): void {
  if (pending && pending.token === flowToken) finish(pending, { ok: false, reason: "cancelled" });
  if (received && received.token === flowToken) received = null;
}

/** Ends whatever flow is pending (app quit, window gone). */
export function cancelAllConnectorLoopbacks(): void {
  if (pending) finish(pending, { ok: false, reason: "cancelled" });
  received = null;
}

/** The bound address of the pending flow, for diagnostics and tests (never a non-loopback host). */
export function activeConnectorLoopbackAddress(): { address: string; family: string; port: number } | null {
  const addr = pending?.server.address();
  if (!addr || typeof addr === "string") return null;
  return { address: addr.address, family: addr.family, port: addr.port };
}

/**
 * The installed window's `workspace:connector-loopback` call, schema-checked. `active` is the transport's live
 * authorization of the calling frame; anything malformed or unauthorized answers null.
 */
export async function connectorLoopbackCommand(input: unknown, active: () => boolean): Promise<unknown> {
  const parsed = ConnectorLoopbackCommand.safeParse(input);
  if (!parsed.success || !active()) return null;
  const command = parsed.data;
  if (command.op === "prepare") {
    try {
      return await prepareConnectorLoopback({ active });
    } catch {
      return null;
    }
  }
  if (command.op === "await") return awaitConnectorRelease(command.flowToken);
  cancelConnectorLoopback(command.flowToken);
  return true;
}
