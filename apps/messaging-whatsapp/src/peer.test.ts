import http from "node:http";
import https from "node:https";
import net from "node:net";
import { fetch } from "undici";
import { expect, it, vi } from "vitest";
import { ephemeralCertificate, listenLocal } from "../../../infra/messaging/tls-fixture";
import { makePeer } from "./socket";
import { fakePackage } from "./testing";
import { allowData, createTransport, uplink } from "./transport";

it("opens no automatic traffic before attaching the controller", async () => {
  const lib = fakePackage();
  const network = createTransport("http://172.19.0.2:3128");
  try {
    const peer = makePeer(lib, { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, network);
    const opts = lib.config();
    expect(opts?.auth).toBeTruthy();
    expect(opts?.autoConnect).toBe(false);
    expect(opts?.reconnect).toBe(false);
    expect(opts?.markOnlineOnConnect).toBe(false);
    expect(opts?.syncFullHistory).toBe(false);
    expect(opts?.shouldSyncHistoryMessage({})).toBe(false);
    expect(
      opts?.shouldSyncHistoryMessage({ syncType: 0, initialHistBootstrapInlinePayload: Buffer.of(1) }),
    ).toBe(true);
    for (const syncType of [1, 2, 3, 4, 5, 6, 7]) {
      expect(
        opts?.shouldSyncHistoryMessage({ syncType, initialHistBootstrapInlinePayload: Buffer.of(1) }),
      ).toBe(false);
    }
    expect(opts?.shouldSyncHistoryMessage({ syncType: 0 })).toBe(false);
    for (const initialHistBootstrapInlinePayload of ["a", Buffer.alloc(0), Buffer.alloc(256 * 1024 + 1)]) {
      expect(opts?.shouldSyncHistoryMessage({ syncType: 0, initialHistBootstrapInlinePayload })).toBe(false);
    }
    expect(opts?.waWebSocketUrl).toBe("wss://web.whatsapp.com/ws/chat");
    expect(opts?.logger.level).toBe("silent");
    expect(opts?.agent === network.agent && opts.options.dispatcher === network.dispatcher).toBe(true);
    expect(lib.calls).toEqual([]);
    await peer.destroy();
  } finally {
    await network.close();
  }
});
it("reaches the proxy on every subnet a worker can get, sandboxd's own included (ADR-0136)", async () => {
  for (const host of ["10.4.0.2", "172.31.0.2", "192.168.96.2", "198.18.0.2", "198.19.255.242"])
    await createTransport(`http://${host}:3128`).close();
});
it("refuses an untrusted proxy or a message-selected path before TLS", () => {
  for (const proxy of [
    "",
    "http://localhost:3128",
    "http://10.2.3.4:3128/evil",
    "https://example.org",
    "http://127.0.0.1:3128",
    "http://198.17.0.2:3128",
    "http://198.20.0.2:3128",
    "http://198.18.0.300:3128",
  ])
    expect(() => createTransport(proxy)).toThrow();
  for (const url of [
    "https://mmg.whatsapp.net/mms/image/a.enc",
    "https://mmg.whatsapp.net/mms/md-app-state/../media",
    "http://mmg.whatsapp.net/mms/md-app-state/x.enc",
    "https://web.whatsapp.com/",
    "https://mmg.whatsapp.net/mms/md-app-state/%2e%2e/x.enc",
    "https://example.org/mms/md-app-state/x.enc",
    "https://mmg.whatsapp.net:8080/mms/md-app-state/x.enc",
  ])
    expect(allowData(url)).toBe(false);
});
it("uses real, certificate-checked local CONNECT tunnels, blocks redirects and has no direct fallback", async () => {
  const tls = ephemeralCertificate();
  const hit = vi.fn();
  const origin = https.createServer(tls, (req, res) => {
    hit();
    if (req.url?.includes("redirect")) {
      res.writeHead(302, { Location: "https://mmg.whatsapp.net/mms/md-app-state/leak.enc" });
      res.end();
    } else res.end("fixture");
  });
  origin.on("upgrade", (_req, socket) => {
    hit();
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  const target = await listenLocal(origin);
  const seen: string[] = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, client) => {
    seen.push(req.url ?? "");
    const server = net.connect(target, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      client.pipe(server).pipe(client);
    });
    server.on("error", () => client.destroy());
    client.on("error", () => server.destroy());
    client.on("close", () => server.destroy());
  });
  const port = await listenLocal(proxy);
  const network = uplink({ hostname: "127.0.0.1", port, ca: tls.cert });
  function upgrade(path: string, host = "web.whatsapp.com") {
    return new Promise<void>((resolve, reject) => {
      const req = https.request({
        hostname: host,
        port: 443,
        path,
        headers: { Upgrade: "websocket", Connection: "Upgrade", Origin: "https://web.whatsapp.com" },
        agent: network.agent,
      });
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        resolve();
      });
      req.on("error", reject);
      req.end();
    });
  }
  try {
    await upgrade("/ws/chat");
    await upgrade("/ws/chat?ED=dGVzdA");
    await expect(upgrade("/other")).rejects.toThrow();
    await expect(upgrade("/ws/chat", "elsewhere.test")).rejects.toThrow();
    const download = (url: string) =>
      fetch(url, { dispatcher: network.dispatcher, redirect: "manual", signal: AbortSignal.timeout(3000) });
    const ok = await download("https://mmg.whatsapp.net/mms/md-app-state/x.enc?oh=x");
    expect(await ok.text()).toEqual("fixture");
    await expect(download("https://mmg.whatsapp.net/mms/md-app-state/redirect.enc")).rejects.toThrow();
    await expect(download("https://mmg.whatsapp.net/mms/image/never.enc")).rejects.toThrow();
    await expect(download("http://mmg.whatsapp.net/mms/md-app-state/x.enc")).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(4);
    // The SDK calls the Node runtime's fetch, whose handler API differs
    // from the workspace's separately pinned Undici.
    const native = (path: string) =>
      globalThis.fetch("https://mmg.whatsapp.net" + path, {
        dispatcher: network.dispatcher,
        signal: AbortSignal.timeout(3000),
      });
    const data = await native("/mms/md-app-state/native.enc");
    expect(await data.text()).toBe("fixture");
    await expect(native("/mms/md-app-state/redirect.enc")).rejects.toThrow();
    await expect(native("/mms/image/never.enc")).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(6);
    expect(new Set(seen)).toEqual(new Set(["web.whatsapp.com:443", "mmg.whatsapp.net:443"]));
  } finally {
    await network.close();
    proxy.close();
    origin.close();
  }
});

it("routes the exact release's WSS request and application-state stream through a loopback-only peer", async () => {
  const { installedCandidate } = await import("./release");
  const { getHttpStream } = await import("@whiskeysockets/baileys");
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const tls = ephemeralCertificate();
  let upgrades = 0,
    downloads = 0,
    fallback = 0;
  const origin = https.createServer(tls, (req, res) => {
    downloads++;
    if (req.url?.includes("redirect")) {
      res.writeHead(302, { Location: "https://mmg.whatsapp.net/mms/md-app-state/replacement.enc" });
    }
    res.end("local");
  });
  origin.on("upgrade", (req, socket) => {
    if (
      req.url === "/ws/chat" &&
      req.headers.host === "web.whatsapp.com" &&
      req.headers.origin === "https://web.whatsapp.com"
    )
      upgrades++;
    // End the synthetic handshake before it accepts any frame.
    socket.destroy();
  });
  const target = await listenLocal(origin);
  const proxy = http.createServer();
  const tunnels = new Set<string>();
  proxy.on("connect", (req, client) => {
    if (!["web.whatsapp.com:443", "mmg.whatsapp.net:443"].includes(req.url ?? "")) {
      client.destroy();
      return;
    }
    tunnels.add(req.url ?? "");
    const server = net.connect(target, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      client.pipe(server).pipe(client);
    });
    server.on("error", () => client.destroy());
    client.on("error", () => server.destroy());
    client.on("close", () => server.destroy());
  });
  const port = await listenLocal(proxy);
  const network = uplink({ hostname: "127.0.0.1", port, ca: tls.cert });
  const connect = net.Socket.prototype.connect;
  const guard = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const [arg, host] = Array.isArray(args[0]) ? args[0] : args;
    const opts = arg && typeof arg === "object" ? arg : { port: arg, host };
    if (opts.host !== "127.0.0.1" || ![target, port].includes(Number(opts.port))) {
      fallback++;
      throw new Error("Non-fixture connection refused");
    }
    return Reflect.apply(connect, this, args);
  });
  try {
    const state = { creds: provider.initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } };
    const peer = makePeer(provider, state, network);
    try {
      await expect(peer.connect()).rejects.toThrow();
      expect(upgrades).toBe(1);
    } finally {
      await peer.destroy();
    }
    const options = {
      dispatcher: network.dispatcher,
      redirect: "error" as const,
      signal: AbortSignal.timeout(4000),
    };
    const download = (path: string) => getHttpStream("https://mmg.whatsapp.net" + path, options);
    const stream = await download("/mms/md-app-state/example.enc");
    let size = 0;
    for await (const block of stream) size += block.length;
    expect(size).toBe(5);
    await expect(download("/mms/md-app-state/redirect.enc")).rejects.toThrow();
    await expect(download("/mms/image/never.enc")).rejects.toThrow();
    expect(tunnels).toEqual(new Set(["web.whatsapp.com:443", "mmg.whatsapp.net:443"]));
    expect(downloads).toBe(2);
    expect(fallback).toBe(0);
  } finally {
    guard.mockRestore();
    await network.close();
    proxy.close();
    origin.close();
  }
}, 15000);

it("the pinned release socket exposes the pairing code and on-demand history methods of the Peer port", async () => {
  const { installedCandidate } = await import("./release");
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const network = uplink({ hostname: "127.0.0.1", port: 1 }, true);
  try {
    const state = { creds: provider.initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } };
    const peer = makePeer(provider, state, network, true);
    expect(typeof peer.requestPairingCode).toBe("function");
    expect(typeof peer.fetchMessageHistory).toBe("function");
    await peer.destroy();
  } finally {
    await network.close();
  }
});
