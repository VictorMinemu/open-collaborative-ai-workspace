import { randomUUID } from "node:crypto";
import { duplexPair } from "node:stream";
import { answerGrant, brokerGrant, wire } from "@ocw/contracts/messaging-wire";
import { expect, it, vi } from "vitest";
import { resolveBroker } from "./worker-link";

const token = "m".repeat(48);
const scope = { linkId: randomUUID(), organizationId: randomUUID(), writer: randomUUID(), epoch: 2 };
const boot = () =>
  answerGrant(token, brokerGrant(token, "open", scope, Date.now() + 80000), "http://172.26.0.2:3128").boot;
it("resolves a distinct messaging SecretReference and defaults off", () => {
  const store = { resolveSync: vi.fn(() => token) };
  expect(resolveBroker({ OCW_MESSAGING_URL: null }, store)).toBeNull();
  expect(store.resolveSync).not.toHaveBeenCalled();
  expect(resolveBroker({ OCW_MESSAGING_URL: "http://sandboxd:8090" }, store)?.token).toBe(token);
  expect(store.resolveSync).toHaveBeenCalledWith({ provider: "env", key: "OCW_MESSAGING_TOKEN" });
});
it("losing the only stream fails outstanding requests and refuses subsequent frames", async () => {
  const [api, child] = duplexPair();
  const b = boot(),
    a = wire(api, b, "controller"),
    w = wire(child, b, "worker");
  w.handle(async () => {
    w.close();
    return null;
  });
  await expect(a.request({ kind: "prepare", outboxId: randomUUID() })).rejects.toThrow(/closed/);
  await expect(a.request({ kind: "stop", revoke: true })).rejects.toThrow(/closed/);
});
it.each(["replay", "tamper", "other boot"])("closes on %s without repeating a command", async (attack) => {
  const [api, child] = duplexPair();
  const b = boot(),
    a = wire(api, b, "controller", 300);
  let frame: Buffer | undefined;
  child.on("data", (p: Buffer) => {
    frame = Buffer.from(p);
  });
  const w = wire(child, attack === "other boot" ? boot() : b, "worker", 300);
  const fn = vi.fn(async () => ({ kind: "ack" as const }));
  w.handle(fn);
  const r = a.request({ kind: "stop", revoke: false });
  if (attack === "other boot") {
    await expect(r).rejects.toThrow();
    expect(fn).not.toHaveBeenCalled();
  } else {
    await r;
    if (!frame) throw new Error("Missing packet");
    if (attack === "tamper") frame.writeUInt8((frame.at(-1) ?? 0) ^ 1, frame.length - 1);
    api.write(frame);
    await w.closed;
    expect(fn).toHaveBeenCalledOnce();
  }
  a.close();
  w.close();
});
