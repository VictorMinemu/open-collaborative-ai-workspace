import { randomBytes, randomUUID } from "node:crypto";
import { duplexPair } from "node:stream";
import {
  answerGrant,
  brokerGrant,
  MAX_PACKET,
  packetReader,
  readBootstrap,
  sendBootstrap,
  verifyAnswer,
  verifyGrant,
  wire,
} from "@ocw/contracts/messaging-wire";
import { describe, expect, it } from "vitest";
import { relayChild } from "./messaging-link";

const lease = () => ({ organizationId: randomUUID(), linkId: randomUUID(), writer: randomUUID(), epoch: 4 });
const token = randomBytes(48).toString("hex");
const proxy = "http://172.23.0.2:3128";
function boot() {
  const grant = brokerGrant(token, "open", lease(), Date.now() + 80000);
  return answerGrant(token, grant, proxy).boot;
}
describe("authenticated private stdio", () => {
  it("rejects a different account, tenant, writer, epoch, expired grant, wrong broker or injected configuration", () => {
    const signed = brokerGrant(token, "open", lease(), Date.now() + 80000);
    expect(verifyGrant(token, signed)).toBe(true);
    const reply = answerGrant(token, signed, proxy);
    expect(verifyAnswer(token, signed, reply.response)).toEqual(reply.boot);
    for (const mutation of [
      { epoch: 8 },
      { organizationId: randomUUID() },
      { linkId: randomUUID() },
      { writer: randomUUID() },
      { command: "run" },
      { op: "renew" as const },
    ]) {
      expect(verifyGrant(token, { ...signed, ...mutation })).toBe(false);
      expect(() => verifyAnswer(token, { ...signed, ...mutation }, reply.response)).toThrow();
    }
    expect(verifyGrant(token, signed, signed.until + 1)).toBe(false);
    expect(() => verifyAnswer("x".repeat(48), signed, reply.response)).toThrow();
    expect(() =>
      verifyAnswer(token, signed, { ...reply.response, proxy: "http://127.0.0.1:3128" }),
    ).toThrow();
  });
  it("relays only encrypted traffic and selects one child before admitting state", async () => {
    const [api, broker] = duplexPair(),
      [child, attach] = duplexPair();
    const scoped = boot();
    const raw: Buffer[] = [];
    broker.on("data", (b) => raw.push(b));
    const ready = readBootstrap(child);
    await sendBootstrap(attach, scoped);
    const received = await ready;
    const close = relayChild(broker, attach, false);
    const control = wire(api, scoped, "controller"),
      worker = wire(child, received, "worker");
    const sample = randomBytes(32).toString("base64url");
    worker.handle(async (frame) =>
      frame.kind === "prepare" ? { kind: "prepared", ticket: randomUUID() } : null,
    );
    const answer = control.request({ kind: "prepare", outboxId: randomUUID() });
    expect((await answer).kind).toBe("prepared");
    control.handle(async (frame) => (frame.kind === "qr" && frame.value === sample ? { kind: "ack" } : null));
    expect((await worker.request({ kind: "qr", value: sample })).kind).toBe("ack");
    expect(Buffer.concat(raw).includes(sample)).toBe(false);
    close();
    await worker.closed;
    await control.closed;
  });
  it("rejects malformed lengths even with split headers", () => {
    const all: Buffer[] = [];
    const read = packetReader((b) => all.push(b));
    for (const b of [0, 0, 0, 2, 7, 8, 0, 0, 0, 1, 9]) read(Buffer.of(b));
    expect(all.map((b) => b.length)).toEqual([2, 1]);
    expect(() => read(Buffer.alloc(4))).toThrow();
    const b = Buffer.alloc(4);
    b.writeUInt32BE(MAX_PACKET + 1);
    expect(() => read(b)).toThrow();
  });
  it("never silently retransmits a stalled frame", async () => {
    const [a, b] = duplexPair();
    const c = wire(a, boot(), "controller", 40);
    await expect(c.request({ kind: "stop", revoke: false })).rejects.toThrow(/closed/);
    expect(c.live()).toBe(false);
    b.destroy();
  });
});
