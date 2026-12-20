import { randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { answerGrant, brokerGrant, sendBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { fakePackage, upsert } from "../../../../messaging-whatsapp/src/testing";
import { runWorker } from "../../../../messaging-whatsapp/src/worker";
import type { Lease } from "./leases";
import { messagingTest } from "./testing";
import { eventually } from "./testing-telegram";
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
