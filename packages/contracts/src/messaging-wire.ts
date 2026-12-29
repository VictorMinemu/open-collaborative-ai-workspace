// Node-only entrypoint. Keep keys and framing out of the browser barrel.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { type MessagingFrame, MessagingFrameSchema, MessagingLease } from "./messaging-link";

export const MAX_PACKET = 2 * 1024 * 1024;
const MAX_QUEUED = MAX_PACKET * 2;
const nonce = () => randomBytes(32).toString("hex");
const Hex = z.string().regex(/^[0-9a-f]{64}$/);
/**
 * The egress proxy as a worker reaches it: an address of a Docker network, so of a private range, or of 198.18.0.0/15,
 * where sandboxd takes its own subnets once Docker has none left (ADR-0136).
 */
export const WorkerProxyUrl = z
  .string()
  .regex(/^http:\/\/(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|198\.1[89])\.\d{1,3}\.\d{1,3}:3128$/)
  .refine((v) => {
    try {
      return new URL(v).origin === v;
    } catch {
      return false;
    }
  });
export const GrantSchema = MessagingLease.extend({
  version: z.literal(1),
  provider: z.literal("whatsapp"),
  op: z.enum(["open", "renew"]),
  nonce: Hex,
  until: z.int().positive(),
  proof: Hex,
});
export type BrokerGrant = z.infer<typeof GrantSchema>;
const Answer = z.strictObject({ challenge: Hex, proxy: WorkerProxyUrl, proof: Hex });
const BootSchema = MessagingLease.extend({
  version: z.literal(1),
  provider: z.literal("whatsapp"),
  until: z.int().positive(),
  proxy: WorkerProxyUrl,
  secret: Hex,
  channel: Hex,
});
export type Bootstrap = z.infer<typeof BootSchema>;
const invalid = () => new Error("Messaging link closed");
const tag = (token: string, key: string, ...parts: unknown[]) =>
  createHmac("sha256", token)
    .update(JSON.stringify(["ocw.messaging.v1", key, ...parts]))
    .digest("hex");
const valid = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
function grantTag(token: string, g: BrokerGrant) {
  return tag(
    token,
    "grant",
    g.version,
    g.provider,
    g.organizationId,
    g.linkId,
    g.epoch,
    g.writer,
    g.op,
    g.nonce,
    g.until,
  );
}
function timely(until: number, now = Date.now()) {
  return until > now && until <= now + 92000;
}
export function brokerGrant(token: string, op: BrokerGrant["op"], lease: MessagingLease, until: number) {
  const g = GrantSchema.parse({
    ...MessagingLease.parse(lease),
    version: 1,
    provider: "whatsapp",
    op,
    nonce: nonce(),
    until,
    proof: "0".repeat(64),
  });
  if (token.length < 32 || !timely(until)) throw invalid();
  return { ...g, proof: grantTag(token, g) };
}
export function verifyGrant(token: string, value: unknown, now = Date.now()): value is BrokerGrant {
  const g = GrantSchema.safeParse(value);
  return (
    token.length >= 32 &&
    g.success &&
    timely(g.data.until, now) &&
    valid(g.data.proof, grantTag(token, g.data))
  );
}
function derive(token: string, g: BrokerGrant, challenge: string, proxy: string) {
  if (!verifyGrant(token, g)) throw invalid();
  const response = Answer.parse({ challenge, proxy, proof: tag(token, "answer", g.proof, challenge, proxy) });
  const { organizationId, linkId, epoch, writer, until } = g;
  const boot = BootSchema.parse({
    organizationId,
    linkId,
    epoch,
    writer,
    until,
    provider: "whatsapp",
    version: 1,
    proxy,
    secret: tag(token, "stdio", g.proof, response.proof),
    channel: tag(token, "channel", g.proof, response.proof),
  });
  return { response, boot };
}
export function answerGrant(token: string, g: BrokerGrant, proxy: string) {
  return derive(token, g, nonce(), proxy);
}
export function verifyAnswer(token: string, g: BrokerGrant, answer: unknown) {
  const r = Answer.safeParse(answer);
  if (!r.success) throw invalid();
  const derived = derive(token, g, r.data.challenge, r.data.proxy);
  if (!valid(derived.response.proof, r.data.proof)) throw invalid();
  return derived.boot;
}

export function packetReader(take: (packet: Buffer) => void, max = MAX_PACKET) {
  let size = 0,
    offset = 0;
  const header = Buffer.alloc(4);
  let packet: Buffer = header;
  return (chunk: Buffer) => {
    let i = 0;
    while (i < chunk.length) {
      const count = chunk.copy(packet, offset, i, i + packet.length - offset);
      i += count;
      offset += count;
      if (offset < packet.length) break;
      offset = 0;
      if (!size) {
        size = header.readUInt32BE();
        if (size < 1 || size > max) throw invalid();
        packet = Buffer.allocUnsafe(size);
      } else {
        const body = packet;
        packet = header;
        size = 0;
        take(body);
      }
    }
  };
}
function framed(packet: Buffer) {
  if (!packet.length || packet.length > MAX_PACKET) throw invalid();
  const header = Buffer.alloc(4);
  header.writeUInt32BE(packet.length);
  return Buffer.concat([header, packet]);
}
export function sendBootstrap(io: Duplex, boot: Bootstrap) {
  return new Promise<void>((resolve, reject) => {
    if (!timely(boot.until)) return reject(invalid());
    const b = framed(Buffer.from(JSON.stringify(BootSchema.parse(boot))));
    const timer = setTimeout(() => {
      io.destroy();
      reject(invalid());
    }, 5000).unref();
    // The stream owns its copy until the receiver consumes it, even after the write callback.
    io.write(Buffer.from(b), (err) => {
      clearTimeout(timer);
      if (err) reject(invalid());
      else resolve();
    });
    b.fill(0);
  });
}
export function readBootstrap(io: Duplex, timeout = 8000) {
  return new Promise<Bootstrap>((resolve, reject) => {
    const timer = setTimeout(fail, timeout).unref();
    function finish() {
      clearTimeout(timer);
      io.off("data", data).off("error", fail).off("close", fail).off("end", fail);
    }
    function fail() {
      finish();
      io.destroy();
      reject(invalid());
    }
    const read = packetReader((packet) => {
      const value = BootSchema.safeParse(JSON.parse(packet.toString("utf8")));
      packet.fill(0);
      if (!value.success || !timely(value.data.until)) throw invalid();
      finish();
      io.pause();
      resolve(value.data);
    }, 4096);
    function data(b: Buffer) {
      try {
        read(b);
      } catch {
        fail();
      }
    }
    io.on("data", data).once("close", fail).once("end", fail).once("error", fail);
  });
}

const Envelope = z.strictObject({ id: z.uuid(), reply: z.boolean(), frame: MessagingFrameSchema });
type Envelope = z.infer<typeof Envelope>;
type Handler = (frame: MessagingFrame) => Promise<MessagingFrame | null>;
type Role = "controller" | "worker";
type Deferred = {
  resolve: (frame: MessagingFrame) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};
export type Wire = ReturnType<typeof wire>;
function direction(b: Bootstrap, role: Role) {
  const context = JSON.stringify([
    "messaging",
    b.version,
    b.provider,
    b.organizationId,
    b.linkId,
    b.epoch,
    b.writer,
    b.channel,
    role,
  ]);
  const key = Buffer.from(
    hkdfSync("sha256", Buffer.from(b.secret, "hex"), Buffer.from(b.channel, "hex"), context, 32),
  );
  let seq = 0;
  function next() {
    if (seq >= 0xffffffff) throw invalid();
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(++seq, 8);
    return { iv, aad: Buffer.from(`${context}:${seq}`) };
  }
  return {
    key,
    seal(payload: Buffer) {
      const { iv, aad } = next(),
        cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      return framed(Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]));
    },
    open(packet: Buffer) {
      const { iv, aad } = next();
      if (packet.length <= 28 || !packet.subarray(0, 12).equals(iv)) throw invalid();
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(packet.subarray(-16));
      return Buffer.concat([decipher.update(packet.subarray(12, -16)), decipher.final()]);
    },
  };
}
// Every request needs an authenticated, correlated reply. A timeout poisons both directions,
// including any in-flight send. No recovery path replays a possibly submitted frame.
export function wire(io: Duplex, input: Bootstrap, role: Role, timeout = 15000) {
  const b = BootSchema.parse(input);
  if (!timely(b.until)) throw invalid();
  const output = direction(b, role),
    incoming = direction(b, role === "worker" ? "controller" : "worker");
  b.secret = "";
  const pending = new Map<string, Deferred>();
  let handler: Handler | null = null,
    ended = false,
    running = 0,
    bytes = 0,
    until = b.until;
  const done = Promise.withResolvers<void>();
  let expiry = setTimeout(close, until - Date.now()).unref();
  function close() {
    if (ended) return;
    ended = true;
    handler = null;
    clearTimeout(expiry);
    output.key.fill(0);
    incoming.key.fill(0);
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(invalid());
    }
    pending.clear();
    io.destroy();
    done.resolve();
  }
  function live() {
    return !ended && !io.destroyed && until > Date.now();
  }
  function send(message: Envelope) {
    if (!live()) throw invalid();
    const packet = output.seal(Buffer.from(JSON.stringify(Envelope.parse(message))));
    if (io.writableLength + packet.length > MAX_QUEUED) throw invalid();
    io.write(packet, (err) => {
      if (err) close();
    });
  }
  const read = packetReader((packet) => {
    const e = Envelope.parse(JSON.parse(incoming.open(packet).toString("utf8")));
    if (!live()) throw invalid();
    if (e.reply) {
      const p = pending.get(e.id);
      if (!p) throw invalid();
      clearTimeout(p.timer);
      pending.delete(e.id);
      p.resolve(e.frame);
      return;
    }
    running++;
    bytes += packet.length;
    if (!handler || running > 32 || bytes > MAX_QUEUED) throw invalid();
    const timer = setTimeout(close, timeout).unref();
    void handler(e.frame)
      .then((frame) => {
        if (!frame) throw invalid();
        send({ id: e.id, reply: true, frame });
      })
      .catch(close)
      .finally(() => {
        running--;
        bytes -= packet.length;
        clearTimeout(timer);
      });
  });
  io.pause();
  io.on("data", (chunk: Buffer) => {
    try {
      read(chunk);
    } catch {
      close();
    }
  })
    .on("error", close)
    .once("close", close)
    .once("end", close);
  setImmediate(() => {
    if (live()) io.resume();
  });
  return {
    close,
    live,
    closed: done.promise,
    renew(newUntil: number) {
      if (!live() || !timely(newUntil) || newUntil <= until) {
        close();
        throw invalid();
      }
      clearTimeout(expiry);
      until = newUntil;
      expiry = setTimeout(close, until - Date.now()).unref();
    },
    handle(fn: Handler) {
      if (handler || !live()) throw invalid();
      handler = fn;
    },
    request(frame: MessagingFrame, ms = timeout) {
      return new Promise<MessagingFrame>((resolve, reject) => {
        if (!live() || pending.size >= 32) {
          close();
          reject(invalid());
          return;
        }
        const id = randomUUID();
        pending.set(id, { resolve, reject, timer: setTimeout(close, Math.min(ms, timeout)).unref() });
        try {
          send({ id, reply: false, frame });
        } catch {
          close();
        }
      });
    },
  };
}
