import { isIP } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";

const landing = "/shared-file",
  exchange = `${landing}/exchange`;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const loopback = (name: string) =>
  name === "localhost" || name.endsWith(".localhost") || name === "127.0.0.1" || name === "[::1]";

/** The external origin is an operator-owned root, never derived from a request.
 * Compare hostnames independently of scheme and port because cookies ignore ports. */
export function validPublicSite(
  raw: string,
  production: boolean,
  privileged: readonly (string | null | undefined)[],
) {
  const site = URL.parse(raw);
  if (!site || site.origin !== raw || site.username || site.password || site.hostname.length > 253)
    return false;
  const host = site.hostname;
  if (loopback(host)) {
    if (production || (site.protocol !== "http:" && site.protocol !== "https:")) return false;
    if (host !== "[::1]" && !host.split(".").every((s) => dnsLabel.test(s))) return false;
  } else {
    if (
      site.protocol !== "https:" ||
      isIP(host) ||
      !host.includes(".") ||
      !host.split(".").every((s) => dnsLabel.test(s) && !s.startsWith("xn--"))
    )
      return false;
  }
  for (const entry of privileged) {
    if (!entry) continue;
    const parsed = URL.parse(entry);
    if (!parsed) return false;
    const other = parsed.hostname.toLowerCase().replace(/\.$/u, "");
    if (host === other) return false;
    if (!loopback(host) && (host.endsWith(`.${other}`) || other.endsWith(`.${host}`))) return false;
  }
  return true;
}
function matchesHost(value: string | undefined, origin: string | null) {
  if (!value || !origin) return false;
  const expected = new URL(origin).hostname;
  return value.split(",").some((raw) => {
    const host = raw.trim().toLowerCase();
    if (host.includes(expected)) return true;
    return URL.parse(`http://${host}`)?.hostname.replace(/\.$/u, "") === expected;
  });
}

/** Also used by the Fastify request serializer before routing. Never log
 * visitor addresses, accidental path credentials, submitted headers or body. */
export function isPublicRequest(req: FastifyRequest, origin: string | null) {
  return (
    req.url.startsWith(landing) ||
    matchesHost(req.headers.host, origin) ||
    matchesHost(req.headers["x-forwarded-host"]?.toString(), origin)
  );
}
export function publicHeaders(reply: FastifyReply) {
  return reply
    .header("Cache-Control", "private, no-store")
    .header(
      "Content-Security-Policy",
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; sandbox",
    )
    .header("X-Content-Type-Options", "nosniff")
    .header("X-Frame-Options", "DENY")
    .header("X-Robots-Tag", "noindex, nofollow, noarchive")
    .header("Referrer-Policy", "no-referrer")
    .header("Cross-Origin-Resource-Policy", "same-origin")
    .header("Cross-Origin-Opener-Policy", "same-origin")
    .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}
export function publicUnavailable(reply: FastifyReply) {
  if (reply.raw.headersSent || reply.sent) {
    reply.raw.destroy();
    return reply;
  }
  reply.removeHeader("content-disposition").removeHeader("content-length");
  return publicHeaders(reply)
    .status(404)
    .type("application/json")
    .send({ error: "This link is unavailable." });
}

/** Run before the first CORS, authentication or upgrade hook. Both the raw target
 * and the route selected by the router must be the literal supported endpoint. */
export function checkPublicSite(
  req: FastifyRequest,
  reply: FastifyReply,
  origin: string | null,
  proxyConfigured: boolean,
) {
  const raw = req.raw.url,
    route = req.routeOptions.url;
  if (!isPublicRequest(req, origin) && route !== landing && route !== exchange) return;
  publicHeaders(reply);
  if (!origin) return publicUnavailable(reply);
  const site = new URL(origin);
  const h = req.headers;
  const forwarded = h["x-forwarded-host"];
  const allowedProxy = proxyConfigured && !!req.ips && req.ips.length > 1;
  const strictHost =
    forwarded === undefined
      ? h.host === site.host
      : allowedProxy &&
        forwarded === site.host &&
        req.host === site.host &&
        (!matchesHost(h.host, origin) || h.host === site.host);
  if (
    !strictHost ||
    req.host !== site.host ||
    `${req.protocol}:` !== site.protocol ||
    h.forwarded !== undefined ||
    h["x-original-host"] !== undefined ||
    h["x-original-url"] !== undefined ||
    h["x-rewrite-url"] !== undefined ||
    (h["x-forwarded-proto"] !== undefined &&
      (!allowedProxy || `${h["x-forwarded-proto"]}:` !== site.protocol)) ||
    h.cookie !== undefined ||
    h.authorization !== undefined ||
    h["proxy-authorization"] !== undefined ||
    h.range !== undefined ||
    h["if-range"] !== undefined ||
    h.upgrade !== undefined ||
    h["sec-websocket-key"] !== undefined ||
    h["sec-websocket-protocol"] !== undefined ||
    h["content-encoding"] !== undefined ||
    raw !== route ||
    req.url !== route
  )
    return publicUnavailable(reply);
  const dest = h["sec-fetch-dest"];
  if (route === landing && req.method === "GET" && (!dest || dest === "document")) return;
  if (
    route === exchange &&
    req.method === "POST" &&
    h.origin === origin &&
    (h["sec-fetch-site"] === undefined || h["sec-fetch-site"] === "same-origin") &&
    (!dest || dest === "empty") &&
    h["content-type"]?.toLowerCase() === "application/json" &&
    Number(h["content-length"] ?? 0) <= 512
  )
    return;
  return publicUnavailable(reply);
}
