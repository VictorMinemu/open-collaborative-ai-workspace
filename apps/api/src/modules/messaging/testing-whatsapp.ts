import { randomBytes, randomUUID } from "node:crypto";
import { type Duplex, duplexPair } from "node:stream";
import type { MessagingFrame } from "@ocw/contracts";
import { answerGrant, brokerGrant, readBootstrap, sendBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { fakePackage, upsert } from "../../../../messaging-whatsapp/src/testing";
import { runWorker } from "../../../../messaging-whatsapp/src/worker";
import { createPermissionService } from "../organization";
import { opaque } from "./credentials";
import type { Lease } from "./leases";
import type { WindowOptions } from "./personal-window";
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
 * `fetch_history`, `prepare`, `personal_send` (34-16) and `stop` like the worker, and keeps the controller's `start`
 * answer for assertions.
 */
export type SyntheticPeer = {
  started: Promise<MessagingFrame>;
  received: MessagingFrame[];
  /** When each `received` frame arrived (Date.now()), same order: the pacing tests read the gaps. */
  times: number[];
  emit(frame: MessagingFrame): Promise<MessagingFrame>;
  /** Phase 34 windows: the worker caught up (`drained`) or finished a history chunk (`history_done`), on demand. */
  drained(): Promise<MessagingFrame>;
  historyDone(chats?: number, messages?: number): Promise<MessagingFrame>;
  close(): void;
};
type FetchFrame = Extract<MessagingFrame, { kind: "fetch_history" }>;
type SendFrame = Extract<MessagingFrame, { kind: "personal_send" }>;
/** A test's answer to one `fetch_history`: the reply, then frames the worker pushes afterwards (results). */
export type FetchAnswer = { reply: MessagingFrame; after?: MessagingFrame[] };
export function personalWorker() {
  const byId = new Map<string, SyntheticPeer>();
  /** Every `start` frame the controller answered, across links and sessions (the pairing number tests count them). */
  const starts: MessagingFrame[] = [];
  /** How many worker connections the controller opened, per link (a window reuses a running worker). */
  const connects = new Map<string, number>();
  /** Optional per-test answer to `fetch_history` (default: ack, and no results). */
  let onFetch: ((linkId: string, frame: FetchFrame) => FetchAnswer) | undefined;
  /** Phase 34-16: every `personal_send` the worker received, across links and sessions, and how it answers them. */
  const sends: SendFrame[] = [];
  let sendOutcome: "submitted" | "unknown" | "refused" = "submitted";
  /**
   * ADR-0201: a worker image older than the API, whose strict parse closes the wire on a newer start: the newest
   * `frames` it reads (`3` reads `holdLive`, `2` does not), or none.
   */
  let older: 2 | 3 | null = null;
  function syntheticPeer(io: Duplex, linkId: string): SyntheticPeer {
    const received: MessagingFrame[] = [];
    const times: number[] = [];
    const link = (async () => {
      const boot = await readBootstrap(io);
      const w = wire(io, boot, "worker");
      w.handle(async (frame) => {
        received.push(frame);
        times.push(Date.now());
        switch (frame.kind) {
          case "renew":
            w.renew(frame.until);
            return { kind: "ack" };
          case "stop":
            setImmediate(() => w.close());
            return { kind: "stopped", revoked: frame.revoke };
          case "scope":
            return { kind: "ack" };
          // Phase 34-16: one one-use slot per prepare, and the configured outcome for each personal send.
          case "prepare":
            return { kind: "prepared", ticket: randomUUID() };
          case "personal_send":
            sends.push(frame);
            return { kind: "result", outcome: sendOutcome };
          case "fetch_history": {
            const answer = onFetch?.(linkId, frame) ?? { reply: { kind: "ack" } };
            if (answer.after?.length)
              setImmediate(() => {
                void (async () => {
                  for (const next of answer.after ?? []) await w.request(next);
                })().catch(() => {});
              });
            return answer.reply;
          }
          default:
            return null;
        }
      });
      return w;
    })();
    const emit = async (frame: MessagingFrame) => (await link).request(frame);
    const started = link
      .then((w) => w.request({ kind: "ready", available: true }))
      .then(async (frame) => {
        starts.push(frame);
        if (
          older &&
          frame.kind === "start" &&
          ((frame.frames ?? 0) > older || (older < 3 && frame.holdLive))
        ) {
          (await link).close();
          throw new Error("Messaging link closed");
        }
        return frame;
      });
    // A window the controller ends before its worker started leaves this rejected; a test that needs it awaits it.
    started.catch(() => {});
    return {
      received,
      times,
      drained: () => emit({ kind: "drained" }),
      historyDone: (chats = 0, messages = 0) => emit({ kind: "history_done", chats, messages }),
      started,
      emit,
      close: () => void link.then((w) => w.close()).catch(() => {}),
    };
  }
  const connect: ConnectWorker = async (lease, until) => {
    const [server, client] = duplexPair();
    const token = randomBytes(32).toString("hex");
    const { boot } = answerGrant(token, brokerGrant(token, "open", lease, until), "http://172.22.4.2:3128");
    const controller = wire(server, boot, "controller");
    byId.get(lease.linkId)?.close();
    byId.set(lease.linkId, syntheticPeer(client, lease.linkId));
    connects.set(lease.linkId, (connects.get(lease.linkId) ?? 0) + 1);
    setImmediate(() => void sendBootstrap(server, boot).catch(controller.close));
    return { wire: controller, renew: async (next: number) => controller.renew(next) };
  };
  function peer(linkId: string) {
    const current = byId.get(linkId);
    if (!current) throw new Error("No synthetic worker");
    return current;
  }
  return {
    connect,
    peer,
    starts,
    connects: (linkId: string) => connects.get(linkId) ?? 0,
    answerFetch(fn?: (linkId: string, frame: FetchFrame) => FetchAnswer) {
      onFetch = fn;
    },
    sends,
    /** ADR-0201: the next workers refuse a start newer than `frames` (`null`: none), as an older image does. */
    olderImage(frames: 2 | 3 | null) {
      older = frames;
    },
    /** How the worker answers the next `personal_send` frames (default `submitted`). */
    answerSend(outcome: "submitted" | "unknown" | "refused") {
      sendOutcome = outcome;
    },
  };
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

/**
 * A real controller wired to the synthetic personal worker, plus seeding helpers for the personal tables. Its sync
 * windows idle out after 10 minutes unless `windows` shortens them (so suites that do not test windows keep a worker).
 * `module` also wires the API module's own controller to the synthetic worker (the sync job's path).
 */
export function personalFixture(opts: { windows?: Partial<WindowOptions>; module?: boolean } = {}) {
  const worker = personalWorker();
  const get = messagingTest(opts.module ? { messagingWorker: worker.connect } : {});
  let controller: ReturnType<typeof createWhatsAppController> | undefined;
  function current() {
    const s = get();
    controller ??= createWhatsAppController(
      { core: s.core, perms: createPermissionService(s.core) },
      new PairingFrames(),
      worker.connect,
      250,
      { idleMs: 600_000, ...opts.windows },
    );
    return controller;
  }
  return {
    get,
    worker,
    controller: current,
    /** Waits for the window's worker, then completes the verified, drained handshake (a reopened link). */
    async handshake(linkId: string, identity: string) {
      await eventually(async () => {
        try {
          worker.peer(linkId);
          return true;
        } catch {
          return false;
        }
      });
      const peer = worker.peer(linkId);
      const started = await peer.started;
      for (const frame of [{ kind: "identity", identity }, { kind: "drained" }] as const) {
        const reply = await peer.emit(frame);
        if (reply.kind !== "ack") throw new Error(`Handshake refused at ${frame.kind}`);
      }
      return { started, peer };
    },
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
      return { started, emit: peer.emit, received: peer.received, times: peer.times };
    },
    async close() {
      await controller?.close();
    },
  };
}
