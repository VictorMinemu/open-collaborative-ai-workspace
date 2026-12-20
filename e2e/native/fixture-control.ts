import { randomBytes } from "node:crypto";

type Platform = "ios" | "android";
type Step = { scenario: string; platform: Platform; step: string };
const taps = new Set([
  "foreground-tap",
  "background-tap",
  "cold-tap",
  "switched-account-tap",
  "duplicate-tap",
  "signed-out-tap",
]);

// Kept only inside the isolated proof host. Neither endpoint has a write
// method, carries an OCW identity or allows an arbitrary alert or destination.
export function deviceControl() {
  let current: Step | undefined, token: string | undefined;
  let accepted = false,
    consumed = false;
  function reset() {
    token = undefined;
    current = undefined;
    accepted = consumed = false;
  }
  function step(next: Step) {
    if (current?.platform !== next.platform || next.scenario !== "notifications") reset();
    if (next.scenario !== "notifications") return;
    current = next;
    accepted = consumed = false;
    if (["missing-token", "reinstalled"].includes(next.step)) token = undefined;
    if (["granted", "rotated", "disabled"].includes(next.step)) token = randomBytes(32).toString("hex");
  }
  function take(path: string) {
    if (!current) return null;
    if (path === "/__chmu/device/" + current.platform) return token ?? null;
    if (path !== "/__chmu/alert/" + current.platform || consumed) return null;
    if (current.step === "display" ? !accepted : !taps.has(current.step)) return null;
    consumed = true;
    return "generic";
  }
  function accept(platform: Platform, value: string) {
    if (current?.step === "display" && current.platform === platform && token && value === token)
      accepted = true;
  }
  function verifyStep() {
    if (current?.step === "display" && (!accepted || !consumed))
      throw Error("Missing local provider acceptance or screen injection");
    if (current && taps.has(current.step) && !consumed) throw Error("Missing local injection");
  }
  return { step, take, accept, verifyStep, reset };
}

const host = "127.0.0.1:6978";
export const deviceOrigin = "https://" + host;
export function checkFixtureHost(env: NodeJS.ProcessEnv) {
  if (
    env.NODE_ENV === "production" ||
    env.HOST !== "127.0.0.1" ||
    env.OCW_TEST_ROUTES !== "on" ||
    env.OCW_JOBS_WORKER !== "off" ||
    env.OCW_MODEL_PROVIDER !== "mock" ||
    env.OCW_CHMU_EVIDENCE !== "1" ||
    env.OCW_NATIVE_APNS ||
    env.OCW_NATIVE_FCM ||
    env.OCW_TRUSTED_ORIGINS ||
    !/^ocw-chmu-739-[a-f0-9]{8,24}$/u.test(env.COMPOSE_PROJECT_NAME ?? "") ||
    !/^http:\/\/127\.0\.0\.1:69\d\d$/u.test(env.OCW_E2E_API_URL ?? "")
  )
    throw Error("Expected the isolated synthetic workspace");
}

// A direct test import must not be able to point this host at an ordinary
// workspace. Testcontainers maps its two loopback ports at runtime.
export function checkFixtureEndpoints(env: NodeJS.ProcessEnv) {
  function refuse(): never {
    throw Error("Expected isolated fixture endpoints");
  }
  function endpoint(value?: string) {
    if (!value || !URL.canParse(value) || /[?#\s\\]/u.test(value)) return refuse();
    const url = new URL(value);
    if (!url.port || !["127.0.0.1", "localhost"].includes(url.hostname)) return refuse();
    return url;
  }
  const app = endpoint(env.DATABASE_URL);
  const auth = endpoint(env.AUTH_DATABASE_URL);
  const redis = endpoint(env.REDIS_URL);
  if (
    ![app, auth].every((url) => ["postgres:", "postgresql:"].includes(url.protocol)) ||
    app.username !== "ocw_app" ||
    auth.username !== "ocw_auth" ||
    app.host !== auth.host ||
    app.pathname !== auth.pathname ||
    redis.protocol !== "redis:" ||
    redis.hostname !== app.hostname ||
    redis.port === app.port
  )
    return refuse();
  if (app.pathname === "/ocw") {
    if (
      env.NODE_ENV !== "test" ||
      env.OCW_POSTGRES_PORT ||
      env.OCW_REDIS_PORT ||
      env.OCW_E2E_BASE_URL ||
      env.OCW_E2E_WEB_PORT ||
      env.OCW_PUBLIC_WEB_URL !== "http://localhost:3999" ||
      Number(app.port) < 10000 ||
      Number(redis.port) < 10000 ||
      !["", "/"].includes(redis.pathname)
    )
      return refuse();
    return;
  }
  const web = env.OCW_E2E_WEB_PORT ?? "";
  const ports = [app.port, redis.port, web];
  if (
    app.hostname !== "127.0.0.1" ||
    app.pathname !== "/ocw_e2e" ||
    redis.pathname !== "/9" ||
    !ports.every((port) => /^69\d\d$/u.test(port)) ||
    new Set(ports).size !== ports.length ||
    app.port !== env.OCW_POSTGRES_PORT ||
    redis.port !== env.OCW_REDIS_PORT ||
    env.OCW_PUBLIC_WEB_URL !== "http://127.0.0.1:" + web ||
    env.OCW_E2E_BASE_URL !== env.OCW_PUBLIC_WEB_URL
  )
    return refuse();
}

// This narrows a test listener's input. The actual Fastify routes and session
// middleware still determine every identity, authorization and human decision.
export function fixturePath(
  remote: string | undefined,
  method: string | undefined,
  path: string | undefined,
  headers: Record<string, string | string[] | undefined>,
) {
  if (
    remote !== "127.0.0.1" ||
    headers.host !== host ||
    !path ||
    Object.keys(headers).some((k) => /^(?:forwarded|x-forwarded-|x-real-ip)/u.test(k))
  )
    return null;
  if (method === "GET" && /^\/__chmu\/(?:alert|device)\/(?:ios|android)$/u.test(path))
    return !headers.cookie && !headers.authorization ? "test" : null;
  if (headers.origin !== deviceOrigin || headers["x-ocw-client"] !== "mobile") return null;
  if (method === "POST" && /^\/api\/auth\/(?:sign-in\/email|sign-out)$/u.test(path)) return "workspace";
  if (method === "GET" && /^\/api\/auth\/(?:get-session|token)$/u.test(path)) return "workspace";
  if (
    method === "GET" &&
    /^\/api\/v1\/(?:me|approvals-inbox|me\/native-notices|me\/notices\/count)$/u.test(path)
  )
    return "workspace";
  if (
    method === "GET" &&
    /^\/api\/v1\/me\/notices(?:\?tab=(?:open|snoozed|done)(?:&cursor=[a-zA-Z0-9_~.-]{1,200})?)?$/u.test(path)
  )
    return "workspace";
  if (
    method === "POST" &&
    /^\/api\/v1\/(?:native-notices\/retire|me\/native-notices\/(?:register|rotate|status|revoke))$/u.test(
      path,
    )
  )
    return "workspace";
  const match = /^\/api\/v1\/(cards|approvals|me\/notices)\/[a-f0-9-]{36}(?:\/(answer|decision))?$/u.exec(
    path,
  );
  if (!match) return null;
  if (!match[2])
    return method === "GET" || (method === "PATCH" && match[1] === "me/notices") ? "workspace" : null;
  return method === "POST" && (match[1] === "cards" || (match[1] === "approvals" && match[2] === "decision"))
    ? "workspace"
    : null;
}

const decision = /^\/api\/v1\/(?:approvals|cards)\/[0-9a-f-]{36}\/decision$/u;
export function faultPlan(step: string) {
  const offline = ["offline-lock", "lost-before-submit", "offline-sign-out"].includes(step);
  const ambiguous = step === "response-lost";
  let refused = false,
    lost = false,
    replayed = false;
  function before(method?: string, url?: string) {
    if (offline) {
      refused = true;
      return true;
    }
    if (lost && method === "POST" && decision.test(url ?? "")) {
      replayed = true;
      return true;
    }
    return false;
  }
  function after(method: string, url: string, status: number) {
    if (ambiguous && !lost && method === "POST" && decision.test(url) && status >= 200 && status < 300) {
      lost = true;
      return true;
    }
    return false;
  }
  function check() {
    if ((offline && !refused) || (ambiguous && !lost) || replayed)
      throw Error("Unverified interruption or replay");
  }
  return { before, after, check };
}
