// Included only in the isolated smoke image. No live package, accounts or address input.
import { randomInt } from "node:crypto";
import https from "node:https";
import { Duplex } from "node:stream";
import { fetch } from "undici";
import { fakePackage } from "../../apps/messaging-whatsapp/src/testing.ts";
import { runWorker } from "../../apps/messaging-whatsapp/src/worker.ts";

const peer = fakePackage();
const fail = () => new Error("Transport proof failed");
function upgrade(agent) {
  return new Promise((resolve, reject) => {
    const r = https.request({
      hostname: "web.whatsapp.com",
      port: 443,
      path: "/ws/chat?ED=dGVzdA",
      agent,
      headers: { Upgrade: "websocket", Connection: "Upgrade", Origin: "https://web.whatsapp.com" },
      signal: AbortSignal.timeout(5000),
    });
    r.once("error", reject);
    r.once("response", (r) => {
      r.destroy();
      reject(fail());
    });
    r.once("upgrade", (response, socket) => {
      const ok = response.statusCode === 101 && socket.authorized;
      socket.destroy();
      if (!ok) reject(fail());
      else resolve();
    });
    r.end();
  });
}
async function transport(opts) {
  await upgrade(opts.agent);
  const get = (name) => fetch(name, { ...opts.options, signal: AbortSignal.timeout(5000) });
  const base = "https://mmg.whatsapp.net/mms/md-app-state/";
  if ((await (await get(base + "proof.enc")).text()) !== "verified") throw fail();
  for (const url of [base + "redirect.enc", "https://mirror.mmg.whatsapp.net/mms/md-app-state/proof.enc"]) {
    if (
      await get(url).then(
        () => true,
        () => false,
      )
    )
      throw fail();
  }
}
peer.peer.connect = async () => {
  const opts = peer.config();
  if (!opts || opts.autoConnect || opts.reconnect || opts.syncFullHistory) throw fail();
  await transport(opts);
  const id = opts.auth.creds.me?.id ?? `73${randomInt(1000000, 9999999)}:1@s.whatsapp.net`;
  peer.peer.user = { id };
  peer.ev.emit("creds.update", { me: { id } });
  await opts.auth.keys.set({ session: { "smoke-session": { bytes: Buffer.of(4, 2) } } });
  peer.ev.emit("connection.update", { connection: "open", receivedPendingNotifications: true });
};
peer.peer.sendMessage = async () => {
  throw fail();
};
process.once("SIGUSR2", () => peer.ev.emit("creds.update", { pending: true }));
const shut = new AbortController();
for (const event of ["SIGTERM", "SIGINT"]) process.once(event, () => shut.abort());
const stream = Duplex.from({ readable: process.stdin, writable: process.stdout });
void runWorker(stream, peer, shut.signal).then(
  (reason) => process.exit(reason === "stopped" ? 0 : 1),
  () => process.exit(1),
);
