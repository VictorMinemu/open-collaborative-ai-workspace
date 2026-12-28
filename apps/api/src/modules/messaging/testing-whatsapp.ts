import { randomBytes } from "node:crypto";
import { type Duplex, duplexPair } from "node:stream";
import type { MessagingFrame } from "@ocw/contracts";
import { answerGrant, brokerGrant, readBootstrap, sendBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { fakePackage, upsert } from "../../../../messaging-whatsapp/src/testing";
import { runWorker } from "../../../../messaging-whatsapp/src/worker";
import { createPermissionService } from "../organization";
import { opaque } from "./credentials";
import type { Lease } from "./leases";
import { PairingFrames } from "./qr";
import { type MessagingFixture, messagingTest } from "./testing";
import { eventually } from "./testing-telegram";
import { createWhatsAppController } from "./whatsapp";
import type { ConnectWorker, WorkerLink } from "./worker-link";

export function whatsappFixture() {
  const byId = new Map<string, { port: WorkerLink; lib: ReturnType<typeof fakePackage>; lease: Lease }>();
  const connector: ConnectWorker = async (lease, until) => {
    const lib = fakePackage();
    const [server, client] = duplexPair();
    const token = randomBytes(32).toString("hex");
    const { boot } = answerGrant(token, brokerGrant(token, "open", lease, until), "http://172.22.4.2:3128");
    const controller = wire(server, boot, "controller");
    const port = { wire: controller, renew: async (next: number) => controller.renew(next) };
    byId.set(lease.linkId, { port, lib, lease });
    void runWorker(client, lib).catch(() => controller.close());
    setImmediate(() => void sendBootstrap(server, boot).catch(controller.close));
    return port;
  };
  const get = messagingTest({ messagingWorker: connector });
  function peer(id: string) {
    const current = byId.get(id);
    if (!current) throw new Error("No synthetic worker");
    return current;
  }
  async function setup() {
    const s = get(),
      base = "/api/v1/messaging/accounts";
    const made = await s.admin.client.request("POST", base, {
      label: "Synthetic",
      provider: "whatsapp",
      mode: "shared",
    });
    const linkId = String(made.body?.id),
      url = base + "/" + linkId;
    const request = (suffix: string, body: Record<string, unknown>) =>
      s.admin.client.request("POST", url + "/" + suffix, body);
    await s.grant(s.member.userId, ["read"]);
    const acl = [
      { userId: s.admin.userId, operator: true, dispatcher: true, inbox: false },
      { userId: s.member.userId, operator: false, dispatcher: false, inbox: true },
    ];
    const setup = await s.admin.client.request("PATCH", url, {
      acl,
      retentionDays: 7,
      acknowledgeExpiry: true,
      expectedRevision: 1,
    });
    if (setup.status !== 200) throw new Error("Account setup refused");
    const status = async () => (await s.admin.client.request("GET", url)).body;
    const pair = await request("pair", { expectedRevision: 2, acknowledgeRisk: true });
    if (pair.status !== 200) throw new Error(`Pairing unavailable (${pair.status})`);
    const query = {
      expectedRevision: 2,
      epoch: pair.body?.epoch,
      challengeId: pair.body?.challengeId,
      after: 0,
    };
    const ready = () => eventually(async () => !!byId.get(linkId)?.lib.calls.includes("connect"));
    await ready();
    const open = async (id = "10000", drain = true) => {
      const { lib } = peer(linkId);
      lib.peer.user = { id: id + ":1@s.whatsapp.net" };
      lib.ev.emit("creds.update", { me: lib.peer.user });
      lib.ev.emit("connection.update", { connection: "open", receivedPendingNotifications: drain });
      await eventually(async () =>
        ["attention", drain ? "connected" : "syncing"].includes(String((await status())?.status)),
      );
    };
    return {
      linkId,
      url,
      request,
      status,
      query,
      ready,
      open,
      peer: () => peer(linkId),
      incoming: (...texts: string[]) => peer(linkId).lib.ev.emit("messages.upsert", upsert(...texts)),
    };
  }
  return { get, setup, peer };
}

/**
 * Phase 34: a synthetic worker that speaks the link protocol directly, so a test can push the personal frames
 * (`chats`, `personal`, `history_done`) the real worker gains in a later plan. It answers `renew`, `scope`,
 * `fetch_history` and `stop` like the worker, and keeps the controller's `start` answer for assertions.
 */
export type SyntheticPeer = {
  started: Promise<MessagingFrame>;
  received: MessagingFrame[];
  emit(frame: MessagingFrame): Promise<MessagingFrame>;
  close(): void;
};
export function personalWorker() {
  const byId = new Map<string, SyntheticPeer>();
  /** Every `start` frame the controller answered, across links and sessions (the pairing number tests count them). */
  const starts: MessagingFrame[] = [];
  function syntheticPeer(io: Duplex): SyntheticPeer {
    const received: MessagingFrame[] = [];
    const link = (async () => {
      const boot = await readBootstrap(io);
      const w = wire(io, boot, "worker");
      w.handle(async (frame) => {
        received.push(frame);
        switch (frame.kind) {
          case "renew":
            w.renew(frame.until);
            return { kind: "ack" };
          case "stop":
            setImmediate(() => w.close());
            return { kind: "stopped", revoked: frame.revoke };
          case "scope":
          case "fetch_history":
            return { kind: "ack" };
          default:
            return null;
        }
      });
      return w;
    })();
    return {
      received,
      started: link
        .then((w) => w.request({ kind: "ready", available: true }))
        .then((frame) => {
          starts.push(frame);
          return frame;
        }),
      emit: async (frame) => (await link).request(frame),
      close: () => void link.then((w) => w.close()).catch(() => {}),
    };
  }
  const connect: ConnectWorker = async (lease, until) => {
    const [server, client] = duplexPair();
    const token = randomBytes(32).toString("hex");
    const { boot } = answerGrant(token, brokerGrant(token, "open", lease, until), "http://172.22.4.2:3128");
    const controller = wire(server, boot, "controller");
    byId.get(lease.linkId)?.close();
    byId.set(lease.linkId, syntheticPeer(client));
    setImmediate(() => void sendBootstrap(server, boot).catch(controller.close));
    return { wire: controller, renew: async (next: number) => controller.renew(next) };
  };
  function peer(linkId: string) {
    const current = byId.get(linkId);
    if (!current) throw new Error("No synthetic worker");
    return current;
  }
  return { connect, peer, starts };
}

/** A personal link of `owner` (connected once `connect` runs) with the organization switch on. */
export async function seedPersonalLink(
  s: MessagingFixture,
  owner: string,
  scope: "all" | "chosen" | "none" = "chosen",
  retentionDays = 14,
) {
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [s.org],
  );
  const { rows } = await s.su.query(
    `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
       retention_revision,retention_at,risk_by,risk_at,epoch,writer,lease_until,status,enabled,claimed,key_revision)
     values ($1,$2,$2,'whatsapp','personal','WhatsApp',$3,$2,1,now(),$2,now(),1,uuidv7(),now()+interval '80 seconds',
       'syncing',false,false,1) returning id, writer, revision`,
    [s.org, owner, retentionDays],
  );
  const row = rows[0] as { id: string; writer: string; revision: number };
  await s.su.query(
    `insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,history_days,retention_days)
     values ($1,$2,$3,$4,least($5,14),$5)`,
    [s.org, row.id, owner, scope, retentionDays],
  );
  return { organizationId: s.org, linkId: row.id, epoch: 1, writer: row.writer, revision: row.revision };
}

/** A real controller wired to the synthetic personal worker, plus seeding helpers for the personal tables. */
export function personalFixture() {
  const worker = personalWorker();
  const get = messagingTest();
  let controller: ReturnType<typeof createWhatsAppController> | undefined;
  function current() {
    const s = get();
    controller ??= createWhatsAppController(
      { core: s.core, perms: createPermissionService(s.core) },
      new PairingFrames(),
      worker.connect,
      250,
    );
    return controller;
  }
  return {
    get,
    worker,
    link: (owner: string, scope?: "all" | "chosen" | "none", retentionDays?: number) =>
      seedPersonalLink(get(), owner, scope, retentionDays),
    /** Marks one chat (by its id in clear, hashed here as the API does) as allowed. */
    async allow(linkId: string, jid: string) {
      const s = get();
      const done = await s.su.query(
        "update app.messaging_personal_chats set allowed = true, allowed_at = now() where link_id = $1 and handle = $2",
        [linkId, opaque(s.core, "personal-chat", linkId, jid)],
      );
      if (done.rowCount !== 1) throw new Error("No such personal chat");
    },
    /** Starts the controller for the link and completes the worker's verified, drained handshake. */
    async connect(lease: Lease & { revision: number }, identity: string) {
      const { revision, ...rest } = lease;
      await current().start(rest, revision);
      const peer = worker.peer(lease.linkId);
      const started = await peer.started;
      for (const frame of [{ kind: "identity", identity }, { kind: "drained" }] as const) {
        const reply = await peer.emit(frame);
        if (reply.kind !== "ack") throw new Error(`Handshake refused at ${frame.kind}`);
      }
      return { started, emit: peer.emit, received: peer.received };
    },
    async close() {
      await controller?.close();
    },
  };
}
