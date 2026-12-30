import { createCipheriv, createHmac, hkdfSync, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { type MessagingFrame, MessagingKeyBatch, PERSONAL_TRACE_V1 } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ephemeralCertificate, listenLocal } from "../../../infra/messaging/tls-fixture";
import { startSession } from "./lifecycle";
import { contactPaths } from "./names";
import { installedCandidate } from "./release";
import { RELEASE_LINES } from "./release-log";
import type { Candidate, Peer, SocketConfig } from "./socket";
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

/** Encrypts a file as WhatsApp does: AES-256-CBC and the first 10 bytes of the MAC, by keys of its kind. */
function sealed(plain: Uint8Array, mediaKey: Buffer, kind: "History" | "App State") {
  const k = Buffer.from(hkdfSync("sha256", mediaKey, Buffer.alloc(32), `WhatsApp ${kind} Keys`, 112));
  const iv = k.subarray(0, 16);
  const aes = createCipheriv("aes-256-cbc", k.subarray(16, 48), iv);
  const body = Buffer.concat([aes.update(plain), aes.final()]);
  const mac = createHmac("sha256", k.subarray(48, 80)).update(iv).update(body).digest();
  return Buffer.concat([body, mac.subarray(0, 10)]);
}

const CONTACTS_PATH = "/v/t62.36161-24/98765_43210_n.enc?ccb=11-4&oh=01_Q5&oe=6789ABCD&_nc_sid=5e03e0";
type Served = "ok" | "gone" | "corrupt" | "cut" | "closed" | "bomb";
// Past the 64 MiB a history may grow to once inflated, from a few kilobytes: what an oversized history looks like.
const BOMB = deflateSync(Buffer.alloc(72 * 1024 * 1024), { level: 9 });
type Setup = {
  history?: Served;
  contacts?: number;
  relink?: false;
  namesAfterMs?: number;
  lateKey?: true;
  /** An API from before ADR-0190: its start frame carries no `frames`. */
  olderApi?: true;
  /** ADR-0193: the operator turned on asking the phone again for a message that could not be decrypted. */
  phoneRetry?: true;
};
async function linked(chats: number, setup: Setup = {}) {
  const served = setup.history ?? "ok";
  const pairing = setup.relink !== false;
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const { proto, encodeSyncdPatch, newLTHashState } = await import("@whiskeysockets/baileys");
  const at = Math.floor(Date.now() / 1000) - 3600;
  const inline = deflateSync(
    proto.HistorySync.encode({
      syncType: 0,
      conversations: [
        {
          id: "34610000001@s.whatsapp.net",
          name: "Inline",
          conversationTimestamp: at,
          messages: [1, 2, 3].map((n) => ({
            message: {
              key: { remoteJid: "34610000001@s.whatsapp.net", fromMe: n === 2, id: `3EB0HIST${n}` },
              messageTimestamp: at - n * 60,
              message: { conversation: `Earlier ${n}` },
            },
          })),
        },
      ],
    }).finish(),
  );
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
  const archive = sealed(deflateSync(history), mediaKey, "History");
  // The member's contacts, as the account's synced collection holds them.
  const keyId = Buffer.of(0, 0, 0, 1).toString("base64");
  const keyData = { keyData: Buffer.alloc(32, 9), fingerprint: {}, timestamp: at };
  const records = [];
  for (let i = 0; i < (setup.contacts ?? 0); i++) {
    const { patch } = await encodeSyncdPatch(
      {
        type: "critical_unblock_low",
        index: ["contact", `${34620000000 + i}@s.whatsapp.net`],
        syncAction: {
          timestamp: at,
          contactAction: { fullName: `Agenda ${i}`, lidJid: `${80000000 + i}@lid` },
        },
        apiVersion: 2,
        operation: 0,
      },
      keyId,
      newLTHashState(),
      async () => proto.Message.AppStateSyncKeyData.fromObject(keyData),
    );
    records.push(...(patch.mutations ?? []).map((m) => m.record ?? {}));
  }
  const contacts = sealed(
    proto.SyncdSnapshot.encode({
      version: { version: 7 },
      records,
      mac: Buffer.alloc(32),
      keyId: { id: Buffer.from(keyId, "base64") },
    }).finish(),
    mediaKey,
    "App State",
  );
  const collection = {
    tag: "sync",
    attrs: {},
    content: [
      {
        tag: "collection",
        attrs: { name: "critical_unblock_low", version: "7" },
        content: [
          {
            tag: "snapshot",
            attrs: {},
            content: proto.ExternalBlobReference.encode({
              mediaKey,
              directPath: CONTACTS_PATH,
              fileSizeBytes: contacts.length,
            }).finish(),
          },
        ],
      },
    ],
  };
  const groups = {
    tag: "groups",
    attrs: {},
    content: [
      {
        tag: "group",
        attrs: { id: "120363000000000009", subject: "Fixture group", creation: `${at}` },
        content: [],
      },
    ],
  };
  const tls = ephemeralCertificate();
  const hosts: string[] = [];
  const origin = https.createServer(tls, (req, res) => {
    hosts.push(String(req.headers.host));
    if (req.url === CONTACTS_PATH) return void res.end(contacts);
    if (served === "gone") return void res.writeHead(404).end();
    if (served === "corrupt") return void res.end(Buffer.alloc(archive.length, 1));
    if (served === "bomb") return void res.end(sealed(BOMB, mediaKey, "History"));
    if (served !== "cut") return void res.end(archive);
    res.writeHead(200, { "content-length": archive.length });
    res.write(archive.subarray(0, 16));
    setTimeout(() => res.destroy(), 20);
  });
  const target = await listenLocal(origin);
  const tunnels = new Set<string>();
  const proxy = http.createServer();
  proxy.on("connect", (req, client) => {
    if (served === "closed") return void client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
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
  let config: SocketConfig | undefined;
  const offline: Candidate = {
    ...provider,
    makeWASocket(options) {
      // What the release sends, as its own trace line prints it: the stanzas, never a number of ours.
      const inner = options.logger;
      const recorder = {
        ...inner,
        level: "trace",
        trace(context: unknown) {
          const { msg, xml } = (context ?? {}) as { msg?: unknown; xml?: unknown };
          if (msg === "xml send" && typeof xml === "string" && !xml.startsWith("<iq")) sent.push(xml);
        },
        child: () => recorder,
      };
      options = { ...options, logger: recorder as never };
      config = options;
      peer = provider.makeWASocket(options) as unknown as Real;
      peer.connect = async () => {};
      return peer;
    },
  };
  const frames: MessagingFrame[] = [];
  const sent: string[] = [];
  const stored = new Map<string, string | null>();
  const closed: string[] = [];
  if (!pairing) {
    const saved = { ...provider.initAuthCreds(), accountSyncCounter: 1 };
    stored.set("creds/account", JSON.stringify(saved, provider.BufferJSON.replacer));
  }
  const worker = await startSession({
    provider: offline,
    network,
    scope: { linkId: randomUUID(), organizationId: randomUUID(), writer: randomUUID(), epoch: 1 } as never,
    revision: pairing ? 0 : 1,
    pairing,
    namesAfterMs: setup.namesAfterMs ?? 60_000,
    live: () => true,
    personal: {
      scope: { mode: "chosen", chats: [], since: Date.now() - 14 * 86_400_000 },
      ...(pairing ? {} : { names: true as const }),
      // ADR-0193: the API asks the phone again only in a `frames: 3` start.
      ...(setup.olderApi ? {} : { frames: setup.phoneRetry ? (3 as const) : (2 as const) }),
      ...(setup.phoneRetry ? { phoneRetry: true as const } : {}),
    },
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
  if (!setup.lateKey) await config?.auth.keys.set({ "app-state-sync-key": { [keyId]: keyData } });
  const me = { id: `${PHONE}:3@s.whatsapp.net`, lid: "90099999:3@lid", name: "Member" };
  (socket.ev as unknown as { emit(event: string, data: unknown): void }).emit("creds.update", { me });
  // Every query gets an answer: `media_conn` names the regional host first, like a real session, the rest are empty.
  const [, prefix = "", from = ""] = /^(.*?)(\d+)$/.exec(socket.generateMessageTag()) ?? [];
  const answer = (content: unknown[]) => {
    for (let i = Number(from) + 1; i < Number(from) + 400; i++)
      if (socket.ws.listenerCount(`TAG:${prefix}${i}`))
        for (const event of ["frame", `TAG:${prefix}${i}`])
          socket.ws.emit(event, { tag: "iq", attrs: { type: "result" }, content });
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
  content = setup.contacts ? [collection, groups] : [];
  (socket.ev as unknown as { emit(event: string, data: unknown): void }).emit("connection.update", {
    connection: "open",
    ...(pairing ? {} : { receivedPendingNotifications: true }),
  });
  /** A message of the member's own phone, as the server delivers it: `enc` it cannot decrypt, or `plaintext`. */
  const fromPhone = (id: string, body: "undecryptable" | "readable") =>
    socket.ws.emit("CB:message", {
      tag: "message",
      attrs: { id, from: `${PHONE}@s.whatsapp.net`, category: "peer", type: "text", t: String(at + 3600) },
      content: [
        body === "undecryptable"
          ? { tag: "enc", attrs: { v: "2", type: "pkmsg" }, content: Buffer.alloc(80, 7) }
          : {
              tag: "plaintext",
              attrs: {},
              content: proto.Message.encode({
                protocolMessage: { type: 6, appStateSyncKeyShare: { keys: [] } },
              }).finish(),
            },
      ],
    });
  return {
    frames,
    sent,
    fromPhone,
    stored,
    hosts,
    tunnels,
    inline,
    closed,
    worker,
    /** Someone else's message the release fails to handle, with a name that imitates a notice of the phone. */
    spoof: () =>
      config?.logger.error(
        {
          error: new Error("bad"),
          node: `<message id='A1' from='34600000001@s.whatsapp.net' notify='x' category='peer' y=''/>`,
        },
        RELEASE_LINES.handling,
      ),
    notify: (directPath: string | undefined, given: Record<string, unknown> = {}, id = randomUUID()) => {
      socket.ws.emit("frame", {
        tag: "message",
        attrs: { id, category: "peer", from: `${PHONE}@s.whatsapp.net` },
      });
      return (
        socket
          .upsertMessage(
            proto.WebMessageInfo.fromObject({
              key: { remoteJid: `${PHONE}@s.whatsapp.net`, fromMe: true, id },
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
                    ...given,
                  },
                },
              },
            }),
            "notify",
          )
          // As the release's own receive loop does with whatever fails while it handles a message.
          .catch((error: unknown) =>
            config?.logger.error(
              { error, node: `<message id='${id}' category='peer' from='${PHONE}@s.whatsapp.net'/>` },
              RELEASE_LINES.handling,
            ),
          )
      );
    },
    /** The phone shares the key of the synced collections, as a message of its own (APP_STATE_SYNC_KEY_SHARE). */
    shareKey: (id = randomUUID()) => {
      socket.ws.emit("frame", {
        tag: "message",
        attrs: { id, category: "peer", from: `${PHONE}@s.whatsapp.net` },
      });
      return socket.upsertMessage(
        proto.WebMessageInfo.fromObject({
          key: { remoteJid: `${PHONE}@s.whatsapp.net`, fromMe: true, id },
          messageTimestamp: at,
          message: {
            protocolMessage: {
              type: 6,
              appStateSyncKeyShare: {
                keys: [{ keyId: { keyId: Buffer.from(keyId, "base64") }, keyData }],
              },
            },
          },
        }),
        "notify",
      );
    },
    async end() {
      socket.ws.socket = null;
      await worker.stop(false);
      proxy.close();
      origin.close();
    },
  };
}

const words = (frames: MessagingFrame[]) =>
  Object.assign({}, ...frames.map((f) => (f.kind === "trace" ? f.counts : {}))) as Record<string, number>;
const unavailable = { kind: "history_done", chats: 0, messages: 0, unavailable: true };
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
  const s = await linked(3, { history: "gone" });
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

it("refuses a downloaded history past 64 MiB once inflated, before it is decoded, and keeps the link", async () => {
  const s = await linked(3, { history: "bomb" });
  try {
    void s.notify("/v/t62.7114-24/bomb_n.enc?ccb=11-4", { fileLength: BOMB.length + 10 });
    await expect
      .poll(() => s.frames.find((f) => f.kind === "history_done"), { timeout: 15_000 })
      .toEqual(unavailable);
    await expect.poll(() => words(s.frames).refused_size, { timeout: 8000 }).toBe(1);
    expect(words(s.frames).failed_content).toBeUndefined();
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});

it("refuses a history sent inside the notice past 64 MiB once inflated, and keeps the link", async () => {
  const s = await linked(3);
  try {
    void s.notify(undefined, {
      syncType: 0,
      initialHistBootstrapInlinePayload: BOMB,
      mediaKey: undefined,
      fileLength: undefined,
    });
    await expect
      .poll(() => s.frames.find((f) => f.kind === "history_done"), { timeout: 15_000 })
      .toEqual(unavailable);
    await expect.poll(() => words(s.frames).refused_size, { timeout: 8000 }).toBe(1);
    expect(words(s.frames).failed_content).toBeUndefined();
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});

it("lists the chats of a first history sent inside the notice", async () => {
  const s = await linked(3);
  try {
    void s.notify(undefined, {
      syncType: 0,
      initialHistBootstrapInlinePayload: s.inline,
      mediaKey: undefined,
      fileLength: undefined,
    });
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(1);
  } finally {
    await s.end();
  }
});

it("keeps the first history of a chat the member allows after linking, and says where each chat stands (ADR-0190)", async () => {
  const s = await linked(3);
  const texts = () => s.frames.flatMap((f) => (f.kind === "personal" ? f.items.map((m) => m.text) : []));
  try {
    void s.notify(undefined, {
      syncType: 0,
      initialHistBootstrapInlinePayload: s.inline,
      mediaKey: undefined,
      fileLength: undefined,
    });
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(1);
    // Nothing chosen yet: no text leaves the worker, only the chat's newest message without its text.
    await expect
      .poll(() => s.frames.find((f) => f.kind === "anchors"), { timeout: 8000 })
      .toEqual({
        kind: "anchors",
        items: [
          { chat: "34610000001@s.whatsapp.net", id: "3EB0HIST1", fromMe: false, at: expect.any(Number) },
        ],
      });
    expect(texts()).toEqual([]);
    expect(
      s.worker.setScope({
        mode: "chosen",
        chats: ["34610000001@s.whatsapp.net"],
        since: Date.now() - 86_400_000,
      }),
    ).toBe(true);
    await expect.poll(texts, { timeout: 8000 }).toEqual(["Earlier 1", "Earlier 2", "Earlier 3"]);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ held: 3, released: 3 });
  } finally {
    await s.end();
  }
});

it("sends an API from before ADR-0190 only what it reads: no anchors and no newer trace words", async () => {
  const s = await linked(3, { olderApi: true });
  const texts = () => s.frames.flatMap((f) => (f.kind === "personal" ? f.items.map((m) => m.text) : []));
  try {
    void s.notify(undefined, {
      syncType: 0,
      initialHistBootstrapInlinePayload: s.inline,
      mediaKey: undefined,
      fileLength: undefined,
    });
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(1);
    s.worker.setScope({
      mode: "chosen",
      chats: ["34610000001@s.whatsapp.net"],
      since: Date.now() - 86_400_000,
    });
    await expect.poll(texts, { timeout: 8000 }).toEqual(["Earlier 1", "Earlier 2", "Earlier 3"]);
    await new Promise((r) => setTimeout(r, 2500));
    expect(s.frames.some((f) => f.kind === "anchors")).toBe(false);
    const said = Object.keys(words(s.frames));
    expect(said.length).toBeGreaterThan(0);
    expect(said.every((w) => (PERSONAL_TRACE_V1 as readonly string[]).includes(w))).toBe(true);
  } finally {
    await s.end();
  }
});

it.each([
  ["gone", "failed_http"],
  ["corrupt", "failed_content"],
  ["cut", "failed_network"],
  ["closed", "failed_network"],
] as const)("says a history that could not be read is unavailable, and why (%s)", async (history, why) => {
  const s = await linked(3, { history });
  try {
    void s.notify("/v/t62.7114-24/x_n.enc?ccb=11-4");
    await expect.poll(() => s.frames, { timeout: 8000 }).toContainEqual(unavailable);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ notice_recent: 1, [why]: 1 });
    expect(s.frames.filter((f) => f.kind === "history_done")).toHaveLength(1);
  } finally {
    await s.end();
  }
});

it.each([
  ["refused_type", "notice_full", { syncType: 2 }],
  ["refused_size", "notice_recent", { fileLength: 17 * 1024 * 1024 }],
  ["refused_path", "notice_recent", { directPath: "/v/a b" }],
] as const)("says a refused history is unavailable, and why (%s)", async (why, notice, given) => {
  const s = await linked(3);
  try {
    void s.notify("/v/t62.7114-24/x_n.enc?ccb=11-4", given);
    await expect.poll(() => s.frames, { timeout: 8000 }).toContainEqual(unavailable);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ [notice]: 1, [why]: 1 });
  } finally {
    await s.end();
  }
});

it("a refused notice without conversations is counted and loses nothing", async () => {
  const s = await linked(3);
  try {
    void s.notify("/v/t62.7114-24/x_n.enc?ccb=11-4", { syncType: 4 });
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ notice_other: 1 });
    expect(s.frames.some((f) => f.kind === "history_done")).toBe(false);
  } finally {
    await s.end();
  }
});

it("another person's message cannot pass for a lost history of the phone", async () => {
  const s = await linked(3);
  try {
    s.spoof();
    void s.notify("/v/t62.7114-24/x_n.enc?ccb=11-4");
    await expect.poll(() => words(s.frames), { timeout: 8000 }).toMatchObject({ history_set: 1 });
    expect(Object.keys(words(s.frames)).filter((w) => w.startsWith("failed"))).toEqual([]);
    expect(s.frames).not.toContainEqual(unavailable);
  } finally {
    await s.end();
  }
});

it("lists the member's contacts and groups when the history is lost (ADR-0180)", async () => {
  const s = await linked(3, { history: "gone", contacts: 3 });
  try {
    void s.notify("/v/t62.7114-24/gone_n.enc?ccb=11-4");
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(4);
    expect(names(s.frames).map((c) => [c.name, c.nameSource, c.group, c.lastAt])).toEqual([
      ["Fixture group", "subject", true, null],
      ["Agenda 0", "contact", false, null],
      ["Agenda 1", "contact", false, null],
      ["Agenda 2", "contact", false, null],
    ]);
    await expect.poll(() => s.frames).toContainEqual({ ...unavailable, chats: 4 });
    expect(s.tunnels).toEqual(new Set(["mmg.whatsapp.net:443"]));
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});

it("asks for the names by itself when the phone sends no history at all", async () => {
  const s = await linked(0, { contacts: 2, namesAfterMs: 50, relink: false });
  try {
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(3);
    // An existing link: its history state is not touched, and nothing had to be linked again.
    expect(s.frames.some((f) => f.kind === "history_done")).toBe(false);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ contacts: 2, groups: 1 });
    expect(JSON.stringify(s.frames.filter((f) => f.kind === "trace"))).not.toMatch(/\d{7}|Agenda|whatsapp/);
  } finally {
    await s.end();
  }
});

it("lists the contacts when the phone shares their key after the names were asked (ADR-0190)", async () => {
  const s = await linked(0, { contacts: 2, namesAfterMs: 50, relink: false, lateKey: true });
  try {
    // Without the key the release keeps the collection aside and says nothing: only the group arrives.
    await expect.poll(() => names(s.frames).length, { timeout: 8000 }).toBe(1);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ groups: 1 });
    await s.shareKey();
    await expect
      .poll(
        () =>
          names(s.frames)
            .filter((c) => c.nameSource === "contact")
            .map((c) => c.name),
        {
          timeout: 8000,
        },
      )
      .toEqual(["Agenda 0", "Agenda 1"]);
    await expect.poll(() => words(s.frames), { timeout: 4000 }).toMatchObject({ contacts: 2 });
    expect(s.tunnels).toEqual(new Set(["mmg.whatsapp.net:443"]));
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
});

it("a large contact list neither ends the link nor stores where the collection stands", async () => {
  const s = await linked(0, { contacts: 1500, relink: false });
  try {
    await expect.poll(() => names(s.frames).length, { timeout: 20_000 }).toBe(1501);
    expect([...s.stored.keys()].filter((k) => k.startsWith("app-state-sync-version"))).toEqual([]);
    expect(s.closed).toEqual([]);
  } finally {
    await s.end();
  }
}, 30_000);

it("allows only the contacts' own paths of an answer", async () => {
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const { proto } = await import("@whiskeysockets/baileys");
  const answer = (name: string) => ({
    tag: "iq",
    attrs: {},
    content: [
      {
        tag: "sync",
        attrs: {},
        content: [
          {
            tag: "collection",
            attrs: { name },
            content: [
              {
                tag: "snapshot",
                content: proto.ExternalBlobReference.encode({ directPath: "/a/1" }).finish(),
              },
              {
                tag: "patches",
                content: [
                  {
                    tag: "patch",
                    content: proto.SyncdPatch.encode({ externalMutations: { directPath: "/a/2" } }).finish(),
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  expect(contactPaths(provider.proto, answer("critical_unblock_low"))).toEqual(["/a/1", "/a/2"]);
  expect(contactPaths(provider.proto, answer("regular"))).toEqual([]);
  expect(contactPaths(provider.proto, { tag: "message" })).toEqual([]);
});

const total = (frames: MessagingFrame[], word: string) =>
  frames.reduce(
    (n, f) => n + (f.kind === "trace" ? ((f.counts as Record<string, number>)[word] ?? 0) : 0),
    0,
  );
const receipts = (sent: string[], id: string) => sent.filter((x) => x.startsWith(`<receipt id='${id}'`));
it("tells the phone it got a message it could not decrypt, as the release does, while asking again is off (ADR-0193)", async () => {
  const s = await linked(1);
  try {
    s.fromPhone("3EB0PEEROFF1", "undecryptable");
    await expect.poll(() => receipts(s.sent, "3EB0PEEROFF1").length, { timeout: 8000 }).toBe(1);
    expect(receipts(s.sent, "3EB0PEEROFF1")[0]).toContain("type='peer_msg'");
    await expect.poll(() => total(s.frames, "undecrypted_phone"), { timeout: 8000 }).toBe(1);
    expect(total(s.frames, "phone_retry_sent")).toBe(0);
  } finally {
    await s.end();
  }
});

it("asks the phone again at most twice, as a peer retry, and never asks it to resend someone else's message (ADR-0193)", async () => {
  const s = await linked(1, { phoneRetry: true });
  try {
    for (let n = 1; n <= 3; n++) {
      s.fromPhone("3EB0PEERRETRY", "undecryptable");
      await expect.poll(() => receipts(s.sent, "3EB0PEERRETRY").length, { timeout: 8000 }).toBe(n);
    }
    const [first, second, third] = receipts(s.sent, "3EB0PEERRETRY");
    for (const [retry, count] of [
      [first, "1"],
      [second, "2"],
    ] as const) {
      expect(retry).toContain("type='retry'");
      expect(retry).toContain("category='peer'");
      expect(retry).toContain(`<retry count='${count}'`);
      expect(retry).not.toContain("peer_msg");
    }
    expect(first).not.toContain("<keys");
    expect(second).toContain("<keys");
    // After two tries the phone is told the message arrived, as without the setting, so it stops waiting.
    expect(third).toContain("type='peer_msg'");
    expect(s.sent.some((x) => x.startsWith("<message"))).toBe(false);
    await expect.poll(() => total(s.frames, "phone_retry_sent"), { timeout: 8000 }).toBe(2);
    expect(total(s.frames, "phone_retry_answered")).toBe(0);
  } finally {
    await s.end();
  }
});

it("counts a retry the phone answered when the message comes again readable (ADR-0193)", async () => {
  const s = await linked(1, { phoneRetry: true });
  try {
    s.fromPhone("3EB0PEERANSWER", "undecryptable");
    await expect.poll(() => receipts(s.sent, "3EB0PEERANSWER").length, { timeout: 8000 }).toBe(1);
    s.fromPhone("3EB0PEERANSWER", "readable");
    await expect.poll(() => receipts(s.sent, "3EB0PEERANSWER").length, { timeout: 8000 }).toBe(2);
    expect(receipts(s.sent, "3EB0PEERANSWER")[1]).toContain("type='peer_msg'");
    await expect.poll(() => total(s.frames, "phone_retry_answered"), { timeout: 8000 }).toBe(1);
    expect(total(s.frames, "phone_retry_sent")).toBe(1);
  } finally {
    await s.end();
  }
});

it("the pinned release still writes the log sentences the counts depend on", async () => {
  const lib = dirname(createRequire(import.meta.url).resolve("@whiskeysockets/baileys"));
  const read = (file: string) => readFile(join(lib, file), "utf8");
  expect(await read("Socket/messages-recv.js")).toContain(
    `logger.error({ error, node: binaryNodeToString(node) }, '${RELEASE_LINES.handling}')`,
  );
  expect(await read("Utils/decode-wa-message.js")).toContain(`'${RELEASE_LINES.decrypting}'`);
  // ADR-0193: the reviewed patch writes these, with no context.
  const recv = await read("Socket/messages-recv.js");
  expect(recv).toContain(`logger.warn('${RELEASE_LINES.retried}')`);
  expect(recv).toContain(`logger.warn('${RELEASE_LINES.answered}')`);
  const chats = await read("Socket/chats.js");
  expect(chats).toContain(`'${RELEASE_LINES.collection}'`);
  expect(chats).toContain(`logger.warn('${RELEASE_LINES.waited}`);
});
