import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Dispatcher1Wrapper, ProxyAgent } from "undici";

const host = "web.whatsapp.com";
export const socketEndpoint = `wss://${host}/ws/chat`;
const refused = () => new Error("WhatsApp transport refused");
const dataOrigin = "https://mmg.whatsapp.net";

// Only the encrypted application-state path is allowed. Media, history
// archives and server-selected replacement hosts are outside this boundary.
// Phase 34 personal mode adds one path on the same reviewed host: the history
// archive (`md-msg-hist`, media type 7114). No other host, never media.
export function allowData(url: string, personal = false) {
  if (url.length > 4096 || !url.startsWith(dataOrigin)) return false;
  const path = url.slice(dataOrigin.length);
  if (/^\/mms\/md-app-state\/[A-Za-z0-9_-]{1,512}\.enc(?:\?[A-Za-z0-9_=&.%-]+)?$/.test(path)) return true;
  return personal && /^\/v\/t62\.7114-24\/[A-Za-z0-9_-]{1,512}\.enc(?:\?[A-Za-z0-9_=&.%-]+)?$/.test(path);
}
type Endpoint = { hostname: string; port: number; ca?: string };
export function createTransport(proxy: string, personal = false) {
  if (!/^http:\/\/(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}:3128$/.test(proxy))
    throw refused();
  const u = new URL(proxy);
  if (u.origin !== proxy || net.isIPv4(u.hostname) === false) throw refused();
  return uplink({ hostname: u.hostname, port: 3128 }, personal);
}

// Only the private bootstrap supplies an endpoint. Tests supply a loopback trust root.
export function uplink(endpoint: Endpoint, personal = false) {
  const { hostname, port, ca } = endpoint;
  if (!net.isIPv4(hostname) || (ca && hostname !== "127.0.0.1")) throw refused();
  const agent = new https.Agent({ keepAlive: false, maxSockets: 1, maxCachedSessions: 0 });
  // Check the request before Node normalizes path into connection options. This also
  // covers a second request on an existing TLS socket.
  const controlled = agent as https.Agent & {
    addRequest(req: http.ClientRequest, opts: https.RequestOptions): void;
  };
  const add = controlled.addRequest.bind(agent);
  controlled.addRequest = (req, opts) => {
    if (
      (opts.hostname ?? opts.host) !== host ||
      Number(opts.port ?? 443) !== 443 ||
      opts.socketPath ||
      opts.auth ||
      req.method !== "GET" ||
      req.getHeader("origin") !== `https://${host}` ||
      req.getHeader("host") !== host ||
      String(req.getHeader("upgrade")).toLowerCase() !== "websocket" ||
      !/^\/ws\/chat(?:\?ED=[a-zA-Z0-9_-]{1,2048})?$/.test(req.path)
    )
      throw refused();
    add(req, opts);
  };
  const active = new Set<http.ClientRequest>();
  agent.createConnection = (_options, callback) => {
    if (!callback) throw refused();
    const req = http.request({
      hostname,
      port,
      method: "CONNECT",
      path: `${host}:443`,
      agent: false,
      headers: { Host: `${host}:443` },
    });
    active.add(req);
    let settled = false;
    const timer = setTimeout(fail, 10000).unref();
    function fail() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      active.delete(req);
      callback?.(refused(), new net.Socket().destroy());
    }
    req.once("error", fail);
    req.once("response", (res) => {
      res.destroy();
      fail();
    });
    req.once("connect", (response, socket, head) => {
      if (settled || response.statusCode !== 200 || head.length) {
        socket.destroy();
        fail();
        return;
      }
      const secure = tls.connect({
        socket,
        servername: host,
        rejectUnauthorized: true,
        ca,
        ALPNProtocols: ["http/1.1"],
      });
      secure.once("error", fail);
      secure.once("secureConnect", () => {
        if (settled || !secure.authorized) {
          secure.destroy();
          fail();
          return;
        }
        settled = true;
        clearTimeout(timer);
        active.delete(req);
        secure.off("error", fail);
        callback(null, secure);
      });
    });
    req.end();
    return undefined;
  };
  const proxy = new ProxyAgent({
    uri: `http://${hostname}:${port}`,
    proxyTunnel: true,
    requestTls: { rejectUnauthorized: true, ca },
    allowH2: false,
    connectTimeout: 10000,
    bodyTimeout: 20000,
    maxResponseSize: 16 * 1024 * 1024,
  });
  const guarded = proxy.compose((dispatch) => (opts, handler) => {
    if (
      opts.method !== "GET" ||
      opts.body != null ||
      opts.query ||
      opts.upgrade ||
      !opts.origin ||
      ![dataOrigin, dataOrigin + "/"].includes(String(opts.origin)) ||
      !allowData(dataOrigin + opts.path, personal)
    )
      throw refused();
    const start = handler.onResponseStart;
    handler.onResponseStart = function (controller, status, headers, message) {
      if (status >= 300 && status < 400) {
        controller.abort(refused());
        return;
      }
      start?.call(this, controller, status, headers, message);
    };
    return dispatch({ ...opts, origin: dataOrigin, idempotent: false }, handler);
  });
  // Node 24's fetch uses v1 callbacks. The public bridge translates them
  // to Undici 8 and also accepts v2 handlers. Its declaration only exposes
  // the latter. Scope it to this socket, leaving the global dispatcher alone.
  const dispatcher = new Dispatcher1Wrapper(guarded) as Dispatcher1Wrapper &
    NonNullable<RequestInit["dispatcher"]>;
  return {
    agent,
    dispatcher,
    async close() {
      for (const req of active) req.destroy();
      active.clear();
      agent.destroy();
      await proxy.destroy();
    },
  };
}
export type Transport = ReturnType<typeof uplink>;
