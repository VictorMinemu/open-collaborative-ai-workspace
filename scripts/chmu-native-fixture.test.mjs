import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deviceControl } from "../e2e/native/fixture-control.ts";

const action = (platform) => ({ platform, scenario: "notifications" });
test("a synthetic token is never available to production or the wrong platform and rotates independently", () => {
  const c = deviceControl();
  for (const path of ["/__chmu/device/ios", "/__chmu/device/android", "/__chmu/alert/ios"])
    assert.equal(c.take(path), null);
  c.step({ platform: "ios", scenario: "identity", step: "login" });
  assert.equal(c.take("/__chmu/device/ios"), null);
  c.step({ ...action("ios"), step: "missing-token" });
  assert.equal(c.take("/__chmu/device/ios"), null);
  c.step({ ...action("ios"), step: "granted" });
  const token = c.take("/__chmu/device/ios");
  assert.match(token, /^[a-f0-9]{64}$/u);
  assert.equal(c.take("/__chmu/device/ios"), token);
  for (const path of [
    "/__chmu/device/ios/",
    "/__chmu/device/ios?token",
    "/__chmu/device/android",
    "/__chmu/alert/ios",
    "/__chmu/alert/ios?x=1",
  ])
    assert.equal(c.take(path), null);
  c.step({ ...action("ios"), step: "rotated" });
  assert.notEqual(c.take("/__chmu/device/ios"), token);
  c.step({ ...action("ios"), step: "reinstalled" });
  assert.equal(c.take("/__chmu/device/ios"), null);
  c.step({ ...action("android"), step: "granted" });
  assert.equal(c.take("/__chmu/device/ios"), null);
  assert.match(c.take("/__chmu/device/android"), /^[a-f0-9]{64}$/u);
  c.reset();
  assert.equal(c.take("/__chmu/device/android"), null);
});
test("only a newly accepted local delivery to this exact synthetic token permits one generic display", () => {
  const c = deviceControl();
  const ios = action("ios"),
    set = (step) => c.step({ ...ios, step });
  set("granted");
  const first = c.take("/__chmu/device/ios");
  set("rotated");
  const token = c.take("/__chmu/device/ios");
  const display = () => c.take("/__chmu/alert/ios");
  c.accept("ios", token);
  set("display");
  assert.equal(display(), null);
  assert.throws(() => c.verifyStep());
  c.accept("android", token);
  c.accept("ios", first);
  assert.equal(display(), null);
  c.accept("ios", token);
  assert.equal(c.take("/__chmu/alert/android"), null);
  assert.equal(display(), "generic");
  assert.equal(display(), null);
  c.verifyStep();
  set("foreground-tap");
  assert.equal(display(), "generic");
  assert.equal(display(), null);
  set("os-revoked");
  assert.equal(display(), null);
});
test("the native notification injection is a fixed time-delayed local alert with no routing input", () => {
  const path = "e2e/native/notification.fixture.ts";
  const code = readFileSync(path, "utf8");
  for (const name of [
    "OCWSyntheticDelivery",
    "scheduleNotificationAsync",
    "Open the app to check your inbox.",
    "ocw-inbox",
    "sandbox",
    "https://127.0.0.1:6978",
    "getPermissionsAsync",
  ])
    assert.ok(code.includes(name));
  assert.doesNotMatch(
    code,
    /accessToken|ExpoPushToken|Authorization|badge:|url:|data:|payload:|identifier:|actionId:|addPushTokenListener/u,
  );
  const src = readFileSync("apps/mobile/src/platform.ts", "utf8");
  assert.doesNotMatch(src, /OCWSyntheticDelivery|notification\.fixture|scheduleNotificationAsync/u);
});

test("host keeps the normal protected origin, routes and authority, only under the private disposable runner", async () => {
  const { checkFixtureHost, fixturePath } = await import("../e2e/native/fixture-control.ts");
  const env = {
    OCW_TEST_ROUTES: "on",
    OCW_JOBS_WORKER: "off",
    OCW_MODEL_PROVIDER: "mock",
    OCW_CHMU_EVIDENCE: "1",
    OCW_TRUSTED_ORIGINS: "",
    HOST: "127.0.0.1",
    COMPOSE_PROJECT_NAME: "ocw-chmu-739-aa123456",
    OCW_E2E_API_URL: "http://127.0.0.1:6990",
  };
  checkFixtureHost(env);
  for (const patch of [
    { OCW_TEST_ROUTES: "off" },
    { OCW_JOBS_WORKER: "on" },
    { HOST: "0.0.0.0" },
    { NODE_ENV: "production" },
    { COMPOSE_PROJECT_NAME: "dev" },
    { OCW_NATIVE_APNS: "present" },
    { OCW_NATIVE_FCM: "present" },
    { OCW_TRUSTED_ORIGINS: "https://different.invalid" },
    { OCW_CHMU_EVIDENCE: "0" },
  ]) {
    assert.throws(() => checkFixtureHost({ ...env, ...patch }));
  }
  const headers = { host: "127.0.0.1:6978", origin: "https://127.0.0.1:6978", "x-ocw-client": "mobile" };
  const valid = (method, url, changes = {}) =>
    fixturePath("127.0.0.1", method, url, { ...headers, ...changes });
  for (const [method, url] of [
    ["POST", "/api/auth/sign-in/email"],
    ["GET", "/api/auth/get-session"],
    ["GET", "/api/auth/token"],
    ["GET", "/api/v1/me"],
    ["POST", "/api/v1/me/native-notices/register"],
  ]) {
    assert.equal(valid(method, url), "workspace");
    for (const patch of [
      { host: "other" },
      { origin: "http://127.0.0.1:6978" },
      { "x-ocw-client": "web" },
      { "x-forwarded-host": "other" },
    ])
      assert.equal(valid(method, url, patch), null);
  }
  for (const url of ["/__chmu/device/ios", "/__chmu/alert/android"]) {
    assert.equal(valid("GET", url), "test");
    assert.equal(valid("POST", url), null);
    for (const patch of [{ cookie: "private" }, { authorization: "private" }])
      assert.equal(valid("GET", url, patch), null);
  }
  for (const path of [
    "/api/v1/test",
    "/api/v1/me/../test",
    "/api/auth/sign-up/email",
    "https://different.invalid",
    "/__chmu/device/ios?x=1",
    "/api/v1/me#details",
  ])
    assert.equal(valid("GET", path), null);
  assert.equal(fixturePath("192.0.2.1", "GET", "/api/v1/me", headers), null);
});
test("the staged source alone binds synthetic alerts to the user's current OS permission and keeps both plugin checks", async () => {
  const { proofSource } = await import("./chmu-native-build.mjs");
  const source = readFileSync("apps/mobile/src/platform.ts", "utf8"),
    staged = proofSource(source);
  assert.ok(staged.includes("OCWSyntheticDelivery(os, Notifications"));
  assert.ok(staged.includes("await device.permission()"));
  assert.ok(
    staged.indexOf("await androidChannel()", staged.indexOf("async token()")) <
      staged.indexOf("OCWTestDeviceToken(os)"),
  );
  assert.ok(staged.includes("getDevicePushTokenAsync()"));
  assert.throws(() => proofSource(source.replace("return { device, listen };", "return nothing;")));
});

test("only a protected test host can stage device credentials, drive the registered worker or inject the fixed payload", () => {
  const server = readFileSync("apps/api/src/testing-native-host.ts", "utf8");
  const arm = server.indexOf("checkFixtureHost("),
    provider = server.indexOf("await localNativeProvider(");
  assert.ok(arm > 0 && arm < provider && provider < server.indexOf("await buildApp("));
  for (const fragment of [
    "await server.app.ready()",
    'await server.core.jobs.drain("notice.native_alert")',
    "OCW_PUBLIC_API_URL: deviceOrigin",
    "fixturePath(",
    "control.verifyStep()",
    'listener.listen(6978, "127.0.0.1"',
    "provider.stop()",
    "server.close()",
  ])
    assert.ok(server.includes(fragment), fragment);
  assert.doesNotMatch(
    server,
    /rejectUnauthorized|trustProxy|process\.env\.|\.log\(|listen\(.*0\.0\.0\.0|\.sql|insert into|setCookie|skipVerify|OCW_TRUSTED_ORIGINS:/u,
  );
  const guard = readFileSync("scripts/chmu-native-platforms.mjs", "utf8");
  const gated = guard.slice(guard.indexOf("export async function performNative("));
  assert.ok(gated.indexOf("ownsLock();") < gated.indexOf("await prepareBinaries("));
  assert.ok(gated.indexOf("await prepareBinaries(") < gated.indexOf("await openNativeFixture("));
  assert.match(gated, /finally\s*\{\s*await host\.close\(\)/u);
});
test("simulated outages and ambiguous commits cannot become a retryable instruction", async () => {
  const { faultPlan } = await import("../e2e/native/fixture-control.ts");
  for (const stage of ["offline-lock", "offline-sign-out", "lost-before-submit"]) {
    const plan = faultPlan(stage);
    assert.equal(plan.before(), true);
    assert.equal(plan.after("GET", "/api/v1/approvals-inbox", 200), false);
    plan.check();
  }
  for (const stage of ["login", "notice", "responded", "preview"]) {
    const plan = faultPlan(stage);
    assert.equal(plan.before(), false);
    assert.equal(plan.after("POST", "/api/v1/approvals/" + "a".repeat(36) + "/decision", 200), false);
  }
  const uncertain = faultPlan("response-lost");
  const approval = "/api/v1/approvals/" + "a".repeat(36) + "/decision";
  assert.equal(uncertain.before(), false);
  assert.equal(uncertain.after("POST", approval, 409), false);
  assert.equal(uncertain.after("GET", approval, 200), false);
  assert.equal(uncertain.after("POST", "/api/auth/sign-in/email", 200), false);
  assert.throws(() => uncertain.check());
  assert.equal(uncertain.after("POST", approval, 200), true);
  uncertain.check();
  assert.equal(uncertain.before("POST", approval), true);
  assert.equal(uncertain.before("GET", "/api/v1/approvals-inbox"), false);
  assert.throws(() => uncertain.check());
});

test("fixture delivery observer only runs after local payload, signature and provider response checks", () => {
  const body = readFileSync("apps/api/src/testing-native-provider.ts", "utf8");
  const accepted = body.indexOf("accepted?.(");
  assert.ok(accepted > body.indexOf('if (result === "gone")'));
  assert.ok(accepted < body.lastIndexOf("res.writeHead(200"));
  assert.equal(body.split("accepted?.(").length, 2);
});

test("the TLS fixture admits only its own local application, auth and Redis endpoints", async () => {
  const { checkFixtureEndpoints } = await import("../e2e/native/fixture-control.ts");
  const env = {
    DATABASE_URL: "postgres://ocw_app:test@127.0.0.1:6987/ocw_e2e",
    AUTH_DATABASE_URL: "postgresql://ocw_auth:test@127.0.0.1:6987/ocw_e2e",
    REDIS_URL: "redis://127.0.0.1:6988/9",
    OCW_PUBLIC_WEB_URL: "http://127.0.0.1:6989",
    OCW_E2E_BASE_URL: "http://127.0.0.1:6989",
    OCW_POSTGRES_PORT: "6987",
    OCW_REDIS_PORT: "6988",
    OCW_E2E_WEB_PORT: "6989",
  };
  checkFixtureEndpoints(env);
  for (const patch of [
    { DATABASE_URL: "not a URL" },
    { DATABASE_URL: env.DATABASE_URL.replace("ocw_app", "postgres") },
    { DATABASE_URL: env.DATABASE_URL.replace("6987", "5432"), OCW_POSTGRES_PORT: "5432" },
    { DATABASE_URL: env.DATABASE_URL.replace("ocw_e2e", "ocw") },
    { AUTH_DATABASE_URL: env.AUTH_DATABASE_URL.replace("6987", "6986") },
    { AUTH_DATABASE_URL: env.AUTH_DATABASE_URL.replace("ocw_auth", "ocw_app") },
    { AUTH_DATABASE_URL: env.AUTH_DATABASE_URL.replace("127.0.0.1", "remote.invalid") },
    { AUTH_DATABASE_URL: env.AUTH_DATABASE_URL + "?host=remote.invalid" },
    { REDIS_URL: "redis://127.0.0.1:6988/0" },
    { REDIS_URL: "redis://remote.invalid:6988/9" },
    { REDIS_URL: "redis://127.0.0.1:6988/9#fragment" },
    { OCW_PUBLIC_WEB_URL: "http://remote.invalid:6989" },
    { OCW_PUBLIC_WEB_URL: "http://127.0.0.1:6986" },
    { OCW_E2E_BASE_URL: "http://127.0.0.1:6986" },
    { OCW_POSTGRES_PORT: "6986" },
  ]) {
    assert.throws(
      () => checkFixtureEndpoints({ ...env, ...patch }),
      /^Error: Expected isolated fixture endpoints$/u,
    );
  }
  const transient = {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://ocw_app:test@localhost:54017/ocw",
    AUTH_DATABASE_URL: "postgres://ocw_auth:test@localhost:54017/ocw",
    REDIS_URL: "redis://localhost:54018",
    OCW_PUBLIC_WEB_URL: "http://localhost:3999",
  };
  checkFixtureEndpoints(transient);
  for (const patch of [
    { NODE_ENV: "development" },
    { OCW_POSTGRES_PORT: "6987" },
    { OCW_E2E_BASE_URL: env.OCW_E2E_BASE_URL },
    { AUTH_DATABASE_URL: transient.AUTH_DATABASE_URL.replace("54017", "54019") },
    { DATABASE_URL: transient.DATABASE_URL.replace("localhost", "remote.invalid") },
    { REDIS_URL: "redis://localhost:6379" },
    { REDIS_URL: "redis://localhost:54018/9" },
    { OCW_PUBLIC_WEB_URL: "http://localhost:3998" },
  ])
    assert.throws(() => checkFixtureEndpoints({ ...transient, ...patch }));
});

function proofEnvironment(t) {
  for (const [key, value] of Object.entries({
    EXPO_PUBLIC_OCW_VARIANT: "sandbox",
    EXPO_PUBLIC_OCW_ORIGIN: "https://127.0.0.1:6978",
  })) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
  const timers = new Map();
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    const id = {};
    timers.set(id, { fn, delay });
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    timers.delete(id);
  });
  const calls = [];
  let reply = async () => {
    throw Error("Unexpected test request");
  };
  t.mock.method(globalThis, "fetch", (url, options) => {
    calls.push({ url, options });
    return reply(url, options);
  });
  return {
    calls,
    respond: (f) => {
      reply = f;
    },
    tick(ms) {
      const match = [...timers].filter(([, item]) => item.delay === ms);
      assert.equal(match.length, 1);
      const [id, { fn }] = match[0];
      timers.delete(id);
      return fn();
    },
    timers,
  };
}

test("the staged token source bounds a stalled call and never uses credentials or another origin", async (t) => {
  const f = proofEnvironment(t);
  const { OCWTestDeviceToken } = await import("../e2e/native/token.fixture.ts");
  const token = "a".repeat(64);
  f.respond(async (url) => ({ url, status: 200, text: async () => token }));
  process.env.EXPO_PUBLIC_OCW_VARIANT = "production";
  assert.equal(await OCWTestDeviceToken("ios"), null);
  process.env.EXPO_PUBLIC_OCW_VARIANT = "sandbox";
  process.env.EXPO_PUBLIC_OCW_ORIGIN = "https://other.invalid";
  assert.equal(await OCWTestDeviceToken("ios"), null);
  assert.equal(f.calls.length, 0);
  process.env.EXPO_PUBLIC_OCW_ORIGIN = "https://127.0.0.1:6978";
  assert.equal(await OCWTestDeviceToken("ios"), token);
  const { url, options } = f.calls[0];
  assert.equal(url, "https://127.0.0.1:6978/__chmu/device/ios");
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
  });
  assert.equal(f.timers.size, 0);
  for (const patch of [
    { url: "https://other.invalid" },
    { status: 204 },
    { text: async () => token + "x" },
  ]) {
    f.respond(async (url) => ({ url, status: 200, text: async () => token, ...patch }));
    assert.equal(await OCWTestDeviceToken("android"), null);
  }
  f.respond(
    (url, { signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ url, status: 200, text: async () => token }), {
          once: true,
        }),
      ),
  );
  const stalled = OCWTestDeviceToken("android");
  f.tick(5000);
  assert.equal(await stalled, null);
  assert.equal(f.timers.size, 0);
});

test("the staged alert rechecks consent and expiry after the local response and before scheduling", async (t) => {
  const f = proofEnvironment(t);
  const { OCWSyntheticDelivery } = await import("../e2e/native/notification.fixture.ts");
  const scheduled = [];
  let allowed = false;
  const local = {
    getPermissionsAsync: async () => ({ granted: true }),
    SchedulableTriggerInputTypes: { TIME_INTERVAL: "interval" },
    setNotificationHandler() {},
    scheduleNotificationAsync: async (request) => {
      scheduled.push(request);
      return "synthetic";
    },
  };
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  OCWSyntheticDelivery("android", local, async () => allowed);
  await drain();
  assert.equal(f.calls.length, 0);
  allowed = true;
  const ok = (url) => ({ url, status: 200, text: async () => "generic" });
  f.respond(async (url) => {
    allowed = false;
    return ok(url);
  });
  await f.tick(2000);
  assert.equal(f.calls.length, 1);
  assert.equal(scheduled.length, 0);
  allowed = true;
  f.respond(
    (url, { signal }) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve(ok(url)), { once: true })),
  );
  const stalled = f.tick(2000);
  await drain();
  f.tick(5000);
  await stalled;
  assert.equal(scheduled.length, 0);
  f.respond(async (url) => ok(url));
  await f.tick(2000);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(scheduled, [
    {
      content: { title: "Tandem", body: "Open the app to check your inbox.", sound: false },
      trigger: { type: "interval", seconds: 8, repeats: false, channelId: "ocw-inbox" },
    },
  ]);
});
