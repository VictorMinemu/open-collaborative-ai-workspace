import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makePushTransport, pushKeys, validRegistration } from "./approval-push";

function registration() {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return {
    endpoint: "https://updates.push.services.mozilla.com/wpush/v2/a-long-token",
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: key.getPublicKey().toString("base64url") },
  };
}
const master = Buffer.alloc(32, 1);
describe("background approval delivery", () => {
  it("has a stable signing identity per installation and validates the device point", () => {
    expect(pushKeys(master)).toEqual(pushKeys(master));
    expect(pushKeys(master).publicKey).not.toEqual(pushKeys(Buffer.alloc(32, 2)).publicKey);
    const sub = registration();
    expect(validRegistration(sub)).toBe(true);
    expect(validRegistration({ ...sub, keys: { ...sub.keys, p256dh: `B${"A".repeat(86)}` } })).toBe(false);
    for (const host of ["web.push.apple.com", "w22p.push.apple.com"]) {
      expect(validRegistration({ ...sub, endpoint: `https://${host}/ABC` })).toBe(true);
    }
    for (const endpoint of [
      "https://updates.push.services.mozilla.com:9443/wpush/v2/test",
      "https://updates.push.services.mozilla.com/wpush/v2/test#token",
      "https://push.apple.com.evil.test/a",
      "https://evil.push.apple.com.evil.test/b",
      "https://updates.push.services.mozilla.com/wpush/v2/../../admin",
    ]) {
      expect(validRegistration({ ...sub, endpoint })).toBe(false);
    }
  });
  it("uses encrypted, coalescible requests through guarded egress, with no plaintext notice or credentials", async () => {
    const sub = registration(),
      noticeId = randomUUID();
    const topics = new Set<string>();
    let sends = 0;
    const sender = makePushTransport(pushKeys(master), "https://workspace.example.test", {
      async fetch(url, init, policy) {
        sends++;
        expect(url).toBe(sub.endpoint);
        expect(policy).toMatchObject({ requireHttps: true, maxBytes: 4096 });
        const headers = new Headers(init?.headers);
        expect(headers.get("content-encoding")).toBe("aes128gcm");
        expect(headers.get("authorization")).toMatch(/^vapid t=/);
        expect(headers.get("topic")).toMatch(/^[a-z0-9_-]{32}$/i);
        topics.add(headers.get("topic") ?? "");
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(Uint8Array);
        const body = Buffer.from(init?.body as Uint8Array);
        expect(body.length).toBeGreaterThan(100);
        for (const value of [noticeId, sub.keys.auth, "waiting", "Your approval"])
          expect(body.includes(value)).toBe(false);
        return new Response(null, { status: 201 });
      },
    });
    expect(await sender(sub, { noticeId, waiting: true })).toBe("sent");
    expect(await sender(sub, { noticeId, waiting: false })).toBe("sent");
    expect(topics.size).toBe(1);
    expect(sends).toBe(2);
  });
  it("does not follow redirects, retires expired endpoints and suppresses transport error details", async () => {
    const sub = registration(),
      event = { noticeId: randomUUID(), waiting: true };
    for (const [status, outcome] of [
      [302, "rejected"],
      [404, "gone"],
      [410, "gone"],
      [429, "retry"],
      [503, "retry"],
      [0, "retry"],
    ] as const) {
      const send = makePushTransport(pushKeys(master), "https://workspace.example.test", {
        async fetch() {
          if (!status) throw new Error(sub.endpoint);
          return new Response(null, { status });
        },
      });
      expect(await send(sub, event)).toBe(outcome);
    }
  });
});
