import { once } from "node:events";
import { chmod, mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { RuntimeId } from "@ocw/contracts";
import type { ProxyCredential } from "../runtime.js";
import { FolderFault } from "./native.js";
import { privateDirectory } from "./state.js";

type Fetch = (url: URL, options: RequestInit) => Promise<Response>;
type Use = "catalog" | "session";
const maxBody = 32 * 1024 * 1024;
function deny(res: ServerResponse) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, { "cache-control": "no-store", "content-length": 0 }).end();
}
function target(runtime: RuntimeId, req: IncomingMessage, grant: ProxyCredential, use: Use) {
  const route = req.url;
  const codex = runtime === "codex";
  const allowed =
    !!route &&
    ((req.method === "GET" &&
      /^\/v1\/models(?:\?(?:(?:limit|after_id|before_id|client_version)=[a-z0-9._-]{1,96}&?){1,4})?$/i.test(
        route,
      )) ||
      (!codex && req.method === "HEAD" && route === "/api/hello") ||
      (use === "session" &&
        req.method === "POST" &&
        (codex
          ? route === "/v1/responses"
          : /^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/.test(route))));
  if (!allowed || !route || Date.parse(grant.expiresAt) <= Date.now()) throw new FolderFault("denied");
  const base = new URL(grant.baseUrl);
  if (
    !["https:", "http:"].includes(base.protocol) ||
    base.search ||
    base.hash ||
    base.username ||
    base.password ||
    !base.pathname.endsWith("/api/v1/model-proxy/" + (codex ? "openai/v1" : "anthropic"))
  )
    throw new FolderFault("denied");
  return new URL(grant.baseUrl + (codex ? route.slice(3) : route));
}

/** On the service this is a private Unix socket. Never forward an incoming
 * credential, authority, URL, cookie, account id or redirect. The actual
 * workspace credential only exists on this side of the mount namespace. */
export class FolderModelRelay {
  private state?: { credential: ProxyCredential; use: Use };
  private readonly active = new Set<AbortController>();
  private readonly server = createServer({ maxHeaderSize: 8192, requestTimeout: 30000 }, (req, res) => {
    void this.handle(req, res).catch(() => deny(res));
  });
  private constructor(
    readonly path: string,
    private runtime: RuntimeId,
    private check: () => Promise<void>,
    private send: Fetch,
  ) {}
  static async open(home: string, runtime: RuntimeId, check: () => Promise<void>, send: Fetch = fetch) {
    const dir = await mkdtemp(join(await privateDirectory(home), "relay-"));
    const file = join(dir, "s");
    if (Buffer.byteLength(file) > 100) throw new FolderFault("unsupported");
    const relay = new FolderModelRelay(file, runtime, check, send);
    relay.server.maxConnections = 8;
    relay.server.listen(file);
    await once(relay.server, "listening");
    try {
      await chmod(file, 0o600);
      return relay;
    } catch (err) {
      await relay.close();
      throw err;
    }
  }
  grant(credential: ProxyCredential, use: Use) {
    this.state = { credential, use };
  }
  async close() {
    this.state = undefined;
    for (const c of this.active) c.abort();
    this.server.closeAllConnections();
    if (this.server.listening) await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    await this.check();
    if (req.method === "HEAD" && req.url === "/_ocw_probe" && !this.state) {
      res.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    const auth = this.state;
    if (!auth || this.active.size >= 4) return deny(res);
    const url = target(this.runtime, req, auth.credential, auth.use);
    const headers = new Headers({
      authorization: "Bearer " + auth.credential.token,
      "accept-encoding": "identity",
    });
    if (req.method === "POST") headers.set("content-type", "application/json");
    for (const name of [
      "accept",
      "anthropic-version",
      "anthropic-beta",
      "openai-beta",
      "user-agent",
      "session_id",
      "originator",
      "version",
    ]) {
      const value = req.headers[name];
      if (typeof value === "string" && value.length <= 2048) headers.set(name, value);
    }
    const controller = new AbortController();
    this.active.add(controller);
    res.on("close", () => controller.abort());
    try {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        if (!Buffer.isBuffer(chunk)) throw new FolderFault("invalid");
        size += chunk.length;
        if (size > maxBody || req.method !== "POST") throw new FolderFault("limit");
        chunks.push(chunk);
      }
      await this.check();
      if (this.state !== auth || Date.parse(auth.credential.expiresAt) <= Date.now()) return deny(res);
      const response = await this.send(url, {
        method: req.method,
        headers,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        ...(req.method === "POST" ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return deny(res);
      }
      await this.check();
      res.setHeader("cache-control", "no-store");
      for (const [name, value] of response.headers) {
        if (
          /^(?:content-type|request-id|x-request-id|retry-after|anthropic-ratelimit-[a-z-]+|x-ratelimit-[a-z-]+|x-codex-[a-z-]+)$/i.test(
            name,
          )
        )
          res.setHeader(name, value);
      }
      res.writeHead(response.status);
      if (response.body)
        for await (const part of response.body) {
          if (!res.write(part)) await once(res, "drain", { signal: controller.signal });
        }
      res.end();
    } finally {
      controller.abort();
      this.active.delete(controller);
    }
  }
}
