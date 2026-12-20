import { randomBytes, randomUUID } from "node:crypto";
import { request as https } from "node:https";
import { afterAll, beforeAll, expect, it } from "vitest";
import { InboxList } from "../../../packages/contracts/src/approvals-inbox";
import { NativeBinding, ProtectedInstallation } from "../../../packages/contracts/src/native-notices";
import { DEDICATED_ENV } from "../../../packages/db/src/testing";
import { openNativeFixture } from "../../api/src/testing-native-host";
import { localCertificate } from "../../api/src/testing-native-provider";
import { type SandboxStack, startSandboxStack } from "../../api/src/testing-sandbox";
import { createIdentity, type Transport } from "./identity";
import { loadInbox } from "./inbox";
import { createNavigation } from "./navigation";
import { changeNotice, readNotice } from "./notice-actions";
import { NotificationConsent, type Permission } from "./notification-consent";
import { type PrivateStorage, SecureInstallation } from "./secure-installation";
import { origin, testPhone } from "./test-phone";

let world: SandboxStack;
beforeAll(async () => {
  // The native fixture host accepts only a dedicated test container's `ocw` database (checkFixtureEndpoints), never
  // a clone on the integration run's shared server.
  process.env[DEDICATED_ENV] = "1";
  world = await startSandboxStack({ env: { OCW_PUBLIC_API_URL: origin, OCW_TEST_ROUTES: "on" } });
}, 180000);
afterAll(async () => world?.stop());
const synthetic = { email: "sam@example.test", password: "another-long-password" };
const signal = new AbortController().signal;

it("renews a mobile projection through real Better Auth, then revokes only that login", async () => {
  const login = testPhone(world.stack.baseUrl);
  const access = await login.signIn(synthetic, signal);
  expect(access.owner.userId).toBe(world.samId);
  const next = await login.refresh(access.owner, signal);
  const inbox = InboxList.parse(await next.request("GET", "/approvals-inbox"));
  expect(inbox.total).toBe(0);
  const row = await world.su.query("select client_kind from auth.session where id=$1", [
    next.owner.sessionId,
  ]);
  expect(row.rows).toEqual([{ client_kind: "mobile" }]);
  expect(await login.signOut()).toBe(true);
  await expect(login.refresh(next.owner, signal)).rejects.toMatchObject({ code: "expired" });
  expect((await world.sam.request("GET", "/api/v1/approvals-inbox")).status).toBe(200);
});

it("refreshes the owner inbox, applies a change through the notice module and cannot open another tenant's row", async () => {
  const core = world.stack.built.core;
  const add = async (organizationId: string, userId: string) =>
    core.db.withTenant({ organizationId, userId }, (tx) =>
      core.notices!.write(tx, { kind: "reminder", userId, title: "Review", body: "Synthetic reminder" }),
    );
  const mine = await add(world.orgA, world.samId),
    theirs = await add(world.orgB, world.eveId);
  if (!mine || !theirs) throw Error("Missing disposable reminder");
  const login = testPhone(world.stack.baseUrl);
  const access = await login.signIn(synthetic, signal);
  const page = await loadInbox(access);
  expect(page.notices.map((n) => n.id)).toContain(mine.id);
  await expect(readNotice(access.request, theirs.id)).rejects.toMatchObject({ code: "missing" });
  const row = await readNotice(access.request, mine.id);
  const seen = await changeNotice(access.request, row, { state: "seen" });
  const done = await changeNotice(access.request, seen, { state: "done" });
  expect(done.state).toBe("done");
  expect((await loadInbox(access, "done")).notices.map((n) => n.id)).toContain(mine.id);
  await login.signOut();
});

function privateStorage() {
  const marker = randomUUID();
  let saved: string | null = null;
  const storage: PrivateStorage = {
    get: async () => saved,
    set: async (_, value) => {
      saved = value;
    },
    clear: async () => {
      saved = null;
    },
    generation: async () => marker,
  };
  return { storage, value: () => saved };
}

it("binds only on consent, rotates under the same login, rejects another login and retires immediately before account reuse", async () => {
  const login = testPhone(world.stack.baseUrl),
    otherLogin = testPhone(world.stack.baseUrl);
  const access = await login.signIn(synthetic, signal);
  const other = await otherLogin.signIn(synthetic, signal);
  const scope = {
    platform: "ios",
    appId: "dev.ocw.mobile.synthetic",
    environment: "sandbox",
    origin,
  } as const;
  let permission: Permission = "ask",
    token = randomBytes(32).toString("hex");
  const local = privateStorage();
  const installed = new SecureInstallation(scope, local.storage, login.retire);
  const alerts = new NotificationConsent(
    scope,
    {
      permission: async () => permission,
      request: async () => {
        permission = "granted";
        return permission;
      },
      token: async () => token,
    },
    installed,
  );
  expect(await alerts.refresh(access, signal)).toBe("off");
  expect(await alerts.enable(access, signal)).toBe("on");
  const first = await installed.current(signal);
  if (!first) throw Error("Expected an active installation");
  expect(local.value()?.includes(token)).toBe(false);
  const { installationId, revision, generation, proof } = first;
  const status = "/me/native-notices/status";
  const receipt = { installationId, revision, generation, proof };
  await expect(other.request("POST", status, receipt)).rejects.toMatchObject({ code: "missing" });
  token = randomBytes(32).toString("hex");
  expect(await alerts.refresh(access, signal)).toBe("on");
  const second = await installed.current(signal);
  expect(second?.revision).toBe(first.revision + 1);
  expect(second?.installationId).toBe(installationId);
  await expect(access.request("POST", status, receipt)).rejects.toMatchObject({ code: "missing" });
  if (!second) throw Error("Expected a new installation revision");
  permission = "denied";
  await alerts.beforeResume(signal);
  expect(local.value() === null).toBe(true);
  await expect(
    access.request("POST", status, {
      installationId,
      generation,
      revision: second.revision,
      proof: second.proof,
    }),
  ).rejects.toMatchObject({ code: "missing" });
  expect(await alerts.refresh(access, signal)).toBe("denied");
  await login.signOut();
  await otherLogin.signOut();
});

it("retires the server token if the local installation marker is lost after registration", async () => {
  const login = testPhone(world.stack.baseUrl);
  const access = await login.signIn(synthetic, signal);
  const local = privateStorage();
  const scope = {
    platform: "ios",
    appId: "dev.ocw.mobile.synthetic",
    environment: "sandbox",
    origin,
  } as const;
  const installed = new SecureInstallation(scope, local.storage, login.retire);
  const alerts = new NotificationConsent(
    scope,
    {
      permission: async () => "granted",
      request: async () => "granted",
      token: async () => randomBytes(32).toString("hex"),
    },
    installed,
  );
  let issued: string | undefined;
  const state = async () =>
    (
      await world.su.query(
        `select revoked_at is not null as revoked, secret_id is null and proof_digest is null
       and retire_digest is null as erased from app.native_installations
     where id=$1 and owner_user_id=$2 and organization_id=$3`,
        [issued, world.samId, world.orgA],
      )
    ).rows;
  try {
    let confirmed = false;
    const status = await alerts.enable(
      {
        ...access,
        async request(method, route, body) {
          const reply = await access.request(method, route, body);
          if (route === "/me/native-notices/register") {
            issued = NativeBinding.parse(reply).installationId;
            confirmed = (await state()).some((row) => row.revoked === false && row.erased === false);
            local.storage.generation = async () => {
              throw new Error("Missing install marker");
            };
          }
          return reply;
        },
      },
      signal,
    );
    expect(confirmed).toBe(true);
    expect(status).toBe("reconnect");
    expect(local.value() === null).toBe(true);
    expect(await state()).toEqual([{ revoked: true, erased: true }]);
  } finally {
    await login.signOut();
  }
});

it("binds a real synthetic HTTPS session and local queued alert to the current mobile proof host", async () => {
  const tls = localCertificate("device");
  const base = world.stack.env;
  const host = await openNativeFixture(
    {
      NODE_ENV: "test",
      OCW_TEST_ROUTES: "on",
      OCW_JOBS_WORKER: "off",
      OCW_MODEL_PROVIDER: "mock",
      OCW_CHMU_EVIDENCE: "1",
      HOST: "127.0.0.1",
      COMPOSE_PROJECT_NAME: "ocw-chmu-739-bc06fd94",
      OCW_E2E_API_URL: "http://127.0.0.1:6990",
      DATABASE_URL: base.DATABASE_URL,
      AUTH_DATABASE_URL: base.AUTH_DATABASE_URL,
      REDIS_URL: base.REDIS_URL,
      BETTER_AUTH_SECRET: base.BETTER_AUTH_SECRET,
      OCW_ENCRYPTION_KEY: base.OCW_ENCRYPTION_KEY,
      OCW_SETUP_TOKEN: base.OCW_SETUP_TOKEN,
      OCW_PUBLIC_WEB_URL: base.OCW_PUBLIC_WEB_URL,
    },
    tls,
  );
  try {
    const jar = new Map<string, string>();
    function send(
      path: string,
      method = "GET",
      headers: Record<string, string> = {},
      body?: unknown,
      cookies = false,
    ) {
      return new Promise<{ status: number; value: string }>((resolve, reject) => {
        const target = origin + path;
        const req = https(
          target,
          {
            method,
            ca: tls.cert,
            agent: false,
            headers: { ...headers, ...(cookies && jar.size ? { cookie: [...jar.values()].join("; ") } : {}) },
          },
          (res) => {
            const pieces: Buffer[] = [];
            if (cookies)
              for (const key of res.headers["set-cookie"] ?? []) {
                const token = key.split(";", 1)[0]!;
                jar.set(token.split("=", 1)[0]!, token);
              }
            res.on("data", (part) => pieces.push(Buffer.from(part)));
            res.on("error", reject);
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, value: Buffer.concat(pieces).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    }
    const operations: string[] = [];
    const network: Transport = {
      async exchange(call) {
        if (!call.url.startsWith(origin + "/")) throw Error("Expected the private listener");
        if (call.url === origin + "/api/auth/sign-in/email") operations.push("login");
        if (call.url === origin + "/api/auth/sign-out") operations.push("logout");
        if (call.url === origin + "/api/v1/me/native-notices/register") operations.push("register");
        if (call.url === origin + "/api/v1/native-notices/retire") {
          operations.push(call.cookies || call.headers.authorization ? "unexpected credentials" : "retire");
        }
        const { status, value } = await send(
          call.url.slice(origin.length),
          call.method,
          call.headers,
          call.body,
          call.cookies,
        );
        return { url: call.url, status, body: status >= 400 || !value ? null : JSON.parse(value) };
      },
      discard() {
        jar.clear();
      },
    };
    expect((await send("/api/v1/me")).status).toBe(404);
    const step = (step: string) => host.step({ scenario: "notifications", platform: "ios", step });
    await step("missing-token");
    expect((await send("/__chmu/device/ios")).status).toBe(204);
    const scope = {
      platform: "ios",
      environment: "sandbox",
      appId: "dev.ocw.mobile.synthetic",
      origin,
    } as const;
    const local = privateStorage();
    function launch() {
      const phone = createIdentity(scope, network);
      const vault = new SecureInstallation(scope, local.storage, phone.retire);
      const consent = new NotificationConsent(
        scope,
        {
          permission: async () => "granted",
          request: async () => {
            throw Error("Unexpected OS prompt");
          },
          token: async () => {
            const reply = await send("/__chmu/device/ios");
            return reply.status === 200 ? reply.value : null;
          },
        },
        vault,
      );
      const nav = createNavigation(scope, phone, consent, async () => {
        throw Error("Unexpected handoff");
      });
      return { vault, nav, gate: nav.gate };
    }
    const first = launch();
    await first.gate.signIn(synthetic);
    expect(first.gate.snapshot().state).toBe("ready");
    await first.nav.settings("enable");
    expect(first.gate.snapshot()).toEqual({
      state: "ready",
      page: { screen: "settings", status: "missing-token" },
    });
    expect(operations).toEqual(["login"]);
    await step("granted");
    const token = await send("/__chmu/device/ios");
    expect(token.status).toBe(200);
    expect((await send("/__chmu/device/android")).status).toBe(204);
    await first.nav.settings("enable");
    expect(first.gate.snapshot()).toEqual({ state: "ready", page: { screen: "settings", status: "on" } });
    expect(operations).toEqual(["login", "register"]);
    const binding = await first.vault.current(signal);
    if (!binding) throw Error("Expected a registered installation");
    const core = world.stack.built.core;
    const mine = await core.db.withTenant({ organizationId: world.orgA, userId: world.samId }, (tx) =>
      core.notices!.write(tx, {
        kind: "reminder",
        userId: world.samId,
        title: "Review",
        body: "Synthetic local delivery",
      }),
    );
    expect(mine?.id).toBeTruthy();
    expect((await send("/__chmu/alert/ios")).status).toBe(204);
    await step("display");
    expect((await send("/__chmu/alert/ios")).value).toBe("generic");
    expect((await send("/__chmu/alert/ios")).status).toBe(204);
    host.verifyStep();
    await step("offline-sign-out");
    await first.gate.signOut();
    expect(first.gate.snapshot()).toEqual({ state: "signed-out", reason: "offline" });
    expect(operations).toEqual(["login", "register", "retire", "logout"]);
    expect(jar.size).toBe(0);
    await first.gate.signIn(synthetic);
    expect(first.gate.snapshot()).toEqual({ state: "signed-out", reason: "offline" });
    expect(operations).toEqual(["login", "register", "retire", "logout", "retire"]);
    first.gate.dispose();
    host.verifyStep();
    const pending = ProtectedInstallation.parse(JSON.parse(local.value() ?? "null"));
    expect(pending.kind).toBe("retiring");
    expect(local.value()?.includes(binding.proof)).toBe(false);
    expect(local.value()?.includes(token.value)).toBe(false);
    const state = async () =>
      (
        await world.su.query(
          `select revoked_at is not null as revoked, secret_id is null and proof_digest is null
             and retire_digest is null as erased from app.native_installations
           where id=$1 and owner_user_id=$2 and organization_id=$3`,
          [binding.installationId, world.samId, world.orgA],
        )
      ).rows;
    expect(await state()).toEqual([{ revoked: false, erased: false }]);
    await step("reconnected");
    operations.length = 0;
    const cold = launch();
    await cold.gate.signIn(synthetic);
    expect(cold.gate.snapshot().state).toBe("ready");
    expect(operations).toEqual(["retire", "login"]);
    expect(local.value() === null).toBe(true);
    expect(await state()).toEqual([{ revoked: true, erased: true }]);
    await cold.gate.signOut();
    expect(cold.gate.snapshot()).toEqual({ state: "signed-out" });
    expect(jar.size).toBe(0);
    cold.gate.dispose();
    host.verifyStep();
  } finally {
    await host.close();
  }
}, 60000);
