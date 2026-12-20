import { createECDH, createHash, ECDH, hkdfSync } from "node:crypto";
import { ApprovalPushPayload, ApprovalPushRegistration } from "@ocw/contracts";
import { generateRequestDetails } from "web-push";
import type { Egress } from "../../lib/egress";

/** Separate application-server identity shared by replicas of this installation (ADR-0067).
 * Rejection sampling keeps the derived P-256 scalar in the curve's valid range. */
export function pushKeys(master: Buffer) {
  const curve = createECDH("prime256v1");
  for (let i = 0; i < 8; i++) {
    const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `ocw.approval-web-push.v1.${i}`, 32));
    try {
      curve.setPrivateKey(key);
    } catch {
      continue;
    }
    return { publicKey: curve.getPublicKey().toString("base64url"), privateKey: key.toString("base64url") };
  }
  throw new Error("Unable to derive an application server key");
}

/** A browser supplies a credential, never an arbitrary webhook. Guard both enrollment and use.
 * Restrict the provider paths as well as the HTTPS origin. Egress pins DNS and refuses redirects. */
export function validRegistration(sub: ApprovalPushRegistration): boolean {
  try {
    if (!ApprovalPushRegistration.safeParse(sub).success) return false;
    const u = new URL(sub.endpoint);
    if (u.protocol !== "https:" || u.port || u.hash || u.username || u.password || u.href !== sub.endpoint)
      return false;
    const host = u.hostname;
    const provider =
      (host === "fcm.googleapis.com" && /^\/(?:fcm\/send|wp)\/[^/]+$/.test(u.pathname)) ||
      (host === "updates.push.services.mozilla.com" && /^\/wpush\/v[12]\/[^/]+$/.test(u.pathname)) ||
      (/^[a-z0-9-]+\.push\.apple\.com$/.test(host) && /^\/[^/]+$/.test(u.pathname)) ||
      (/^[a-z0-9-]+\.notify\.windows\.com$/.test(host) && u.pathname === "/" && u.searchParams.has("token"));
    if (!provider) return false;
    const auth = Buffer.from(sub.keys.auth, "base64url");
    if (auth.length !== 16 || auth.toString("base64url") !== sub.keys.auth) return false;
    const key = Buffer.from(sub.keys.p256dh, "base64url");
    return (
      key.length === 65 &&
      key[0] === 4 &&
      ECDH.convertKey(key, "prime256v1").toString("base64url") === sub.keys.p256dh
    );
  } catch {
    return false;
  }
}

export type PushTransport = (
  sub: ApprovalPushRegistration,
  event: ApprovalPushPayload,
) => Promise<"sent" | "gone" | "retry" | "rejected">;

/** web-push only produces an encrypted RFC 8291 envelope and VAPID headers. It never sends.
 * One opaque topic per notice lets an answer supersede a still-undelivered waiting notification. */
export function makePushTransport(
  keys: ReturnType<typeof pushKeys>,
  webUrl: string,
  egress: Pick<Egress, "fetch">,
): PushTransport {
  const web = new URL(webUrl);
  const subject = web.protocol === "https:" ? web.origin : "mailto:postmaster@localhost";
  return async (sub, event) => {
    if (!validRegistration(sub)) return "gone";
    try {
      const topic = createHash("sha256").update(event.noticeId).digest("base64url").slice(0, 32);
      const request = generateRequestDetails(sub, JSON.stringify(ApprovalPushPayload.parse(event)), {
        vapidDetails: { subject, ...keys },
        contentEncoding: "aes128gcm",
        topic,
        urgency: "high",
        TTL: event.waiting ? 600 : 86_400,
      });
      const res = await egress.fetch(
        sub.endpoint,
        { method: "POST", headers: request.headers, body: new Uint8Array(request.body) },
        { timeoutMs: 7000, requireHttps: true, maxBytes: 4096 },
      );
      await res.body?.cancel();
      if (res.ok) return "sent";
      if (res.status === 404 || res.status === 410) return "gone";
      return res.status === 429 || res.status >= 500 ? "retry" : "rejected";
    } catch {
      // No propagated URL, authorization header or key material in a log, trace or failed pg-boss job.
      return "retry";
    }
  };
}
