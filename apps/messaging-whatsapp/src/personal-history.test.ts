import { createCipheriv, createHmac, hkdfSync, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { deflateSync } from "node:zlib";
import { type MessagingFrame, MessagingKeyBatch } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ephemeralCertificate, listenLocal } from "../../../infra/messaging/tls-fixture";
import { startSession } from "./lifecycle";
import { installedCandidate } from "./release";
import type { Candidate, Peer } from "./socket";
import { uplink } from "./transport";

// The member's first history, through the pinned release itself: its media host selection, its download and its key
// writes, against a loopback proxy. A fake package cannot show what these checks are about.
const REGIONAL = "media-mad1-1.cdn.whatsapp.net";
const PHONE = "34600000099";

type Real = Peer & {
  ws: Peer["ws"] & {
    emit(event: string, node: unknown): boolean;
    socket: { readyState: number; send(bytes: unknown, done: () => void): void } | null;
  };
  generateMessageTag(): string;
  refreshMediaConn(): Promise<{ hosts: { hostname: string }[] }>;
  upsertMessage(message: unknown, type: string): Promise<void>;
};

/** Encrypts a history archive as the phone does: deflate, AES-256-CBC and the first 10 bytes of the MAC. */
function sealed(plain: Uint8Array, mediaKey: Buffer) {
  const k = Buffer.from(hkdfSync("sha256", mediaKey, Buffer.alloc(32), "WhatsApp History Keys", 112));
  const iv = k.subarray(0, 16);
  const aes = createCipheriv("aes-256-cbc", k.subarray(16, 48), iv);
  const body = Buffer.concat([aes.update(deflateSync(plain)), aes.final()]);
  const mac = createHmac("sha256", k.subarray(48, 80)).update(iv).update(body).digest();
  return Buffer.concat([body, mac.subarray(0, 10)]);
}

async function linked(chats: number, served = true) {
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const { proto } = await import("@whiskeysockets/baileys");
  const at = Math.floor(Date.now() / 1000) - 3600;
  const history = proto.HistorySync.encode({
    syncType: 3,
    progress: 100,
    conversations: Array.from({ length: chats }, (_, i) => ({
      id: `${34610000000 + i}@s.whatsapp.net`,
      lidJid: `${90000000 + i}@lid`,
      name: `Contact ${i}`,
      conversationTimestamp: at,
      tcToken: Buffer.of(1, 2, 3),
      tcTokenTimestamp: at,
      messages: [],
    })),
  }).finish();
  const mediaKey = Buffer.alloc(32, 7);
  const archive = sealed(history, mediaKey);
  const tls = ephemeralCertificate();
  const hosts: string[] = [];
  const origin = https.createServer(tls, (req, res) => {
    hosts.push(String(req.headers.host));
    if (!served) res.writeHead(404);
    res.end(served ? archive : "");
  });
  const target = await listenLocal(origin);
  const tunnels = new Set<string>();
  const proxy = http.createServer();
  proxy.on("connect", (req, client) => {
    tunnels.add(req.url ?? "");
    const server = net.connect(target, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      client.pipe(server).pipe(client);
    });
    server.on("error", () => client.destroy());
    client.on("error", () => server.destroy());
    client.on("close", () => server.destroy());
  });
  const network = uplink({ hostname: "127.0.0.1", port: await listenLocal(proxy), ca: tls.cert }, true);
  let peer: Real | undefined;
  const offline: Candidate = {
    ...provider,
    makeWASocket(options) {
      peer = provider.makeWASocket(options) as unknown as Real;
      peer.connect = async () => {};
      return peer;
    },
  };
  const frames: MessagingFrame[] = [];
  const stored = new Map<string, string | null>();
  const closed: string[] = [];
  const worker = await startSession({
    provider: offline,
    network,
    scope: { linkId: randomUUID(), organizationId: randomUUID(), writer: randomUUID(), epoch: 1 } as never,
    revision: 0,
    pairing: true,
    live: () => true,
    personal: { scope: { mode: "chosen", chats: [], since: 0 } },
    store: {
      read: async (keys) => keys.map((k) => stored.get(`${k.kind}/${k.id}`) ?? null),
      write: async (given) => {
        const batch = MessagingKeyBatch.parse(given);
        for (const c of batch.changes) stored.set(`${c.kind}/${c.id}`, c.value);
        return batch.revision;
      },
    },
    emit: async (frame) => void frames.push(frame),
    close: (reason) => void closed.push(reason),
  });
  if (!peer) throw new Error("No socket");
  const socket = peer;
  const me = { id: `${PHONE}:3@s.whatsapp.net`, lid: "90099999:3@lid", name: "Member" };
  (socket.ev as unknown as { emit(event: string, data: unknown): void }).emit("creds.update", { me });
  // Every query gets an answer: `media_conn` names the regional host first, like a real session, the rest are empty.
  const [, prefix = "", from = ""] = /^(.*?)(\d+)$/.exec(socket.generateMessageTag()) ?? [];
  const answer = (content: unknown[]) => {
    for (let i = Number(from) + 1; i < Number(from) + 200; i++)
      if (socket.ws.listenerCount(`TAG:${prefix}${i}`))
        socket.ws.emit(`TAG:${prefix}${i}`, { tag: "iq", attrs: { type: "result" }, content });
  };
  const hostList = [
    {
      tag: "media_conn",
      attrs: { auth: "fixture", ttl: "300" },
      content: [REGIONAL, "mmg.whatsapp.net"].map((hostname) => ({ tag: "host", attrs: { hostname } })),
    },
  ];
  let content: unknown[] = hostList;
  socket.ws.socket = {
    readyState: 1,
    send(_bytes, done) {
      done();
      setImmediate(() => answer(content));
    },
  };
  const asked = socket.refreshMediaConn();
  expect((await asked).hosts[0]?.hostname).toBe(REGIONAL);
  content = [];
  (socket.ev as unknown as { emit(event: string, data: unknown): void }).emit("connection.update", {
    connection: "open",
  });
  return {
    frames,
    hosts,
    tunnels,
    closed,
    worker,
    notify: (directPath: string) =>
      socket
        .upsertMessage(
          proto.WebMessageInfo.fromObject({
            key: { remoteJid: `${PHONE}@s.whatsapp.net`, fromMe: true, id: randomUUID() },
            messageTimestamp: at,
            message: {
              protocolMessage: {
                type: 5,
                historySyncNotification: {
                  syncType: 3,
                  progress: 100,
                  directPath,
                  mediaKey,
                  fileLength: archive.length,
                },
              },
            },
          }),
          "notify",
        )
        .catch(() => {}),
    async end() {
      socket.ws.socket = null;
      await worker.stop(false);
      proxy.close();
      origin.close();
    },
  };
}

const names = (frames: MessagingFrame[]) => frames.flatMap((f) => (f.kind === "chats" ? f.items : []));

it.each([
  "/v/t62.7114-24/12345_67890_n.enc?ccb=11-4&oh=01_Q5&oe=6789ABCD&_nc_sid=5e03e0",
  "/o1/v/t24/f2/m269/AQOfixture-name_1?ccb=9-4&oh=01_Q5&oe=6789ABCD&_nc_sid=e6ed6c&_nc_hot=1797290000",
])(
  "lists every chat of a first link whose regional media host is not the reviewed one (%s)",
  async (path) => {
    const s = await linked(3);
    try {
      void s.notify(path);
      await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(3);
      // The archive comes from the one reviewed host. The regional one is never dialled.
      expect(s.tunnels).toEqual(new Set(["mmg.whatsapp.net:443"]));
      expect(new Set(s.hosts)).toEqual(new Set(["mmg.whatsapp.net"]));
      expect(s.frames.at(-1)).toMatchObject({ kind: "history_done", chats: 3 });
      expect(s.closed).toEqual([]);
    } finally {
      await s.end();
    }
  },
);

it("keeps the link when the history brings more keys than one batch takes", async () => {
  const s = await linked(1500);
  try {
    void s.notify("/v/t62.7114-24/big_n.enc?ccb=11-4");
    await expect.poll(() => names(s.frames).length, { timeout: 15_000 }).toBe(1500);
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});

it("says the history is unavailable when its download fails, so nobody waits for chats that will not come", async () => {
  const s = await linked(3, false);
  try {
    void s.notify("/v/t62.7114-24/gone_n.enc?ccb=11-4");
    await expect
      .poll(() => s.frames.find((f) => f.kind === "history_done"), { timeout: 8000 })
      .toEqual({ kind: "history_done", chats: 0, messages: 0, unavailable: true });
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});
