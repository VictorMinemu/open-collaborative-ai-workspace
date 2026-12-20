import { randomBytes, randomUUID } from "node:crypto";
import { InboxList } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BuiltApp, buildApp } from "../../app";
import {
  installationHandle,
  installationPath,
  mobileUser,
  registerInstallation,
  testDevice,
} from "../../testing-native-notices";
import { localNativeProvider } from "../../testing-native-provider";
import {
  callFor,
  decideAs,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";

let f: Fixture;
let provider: Awaited<ReturnType<typeof localNativeProvider>>;
let runner: BuiltApp | undefined;
const queue = "notice.native_alert";
const marker = "native synthetic " + randomUUID();
const asMobile = (name: string) => mobileUser(f.stack.baseUrl, name, "yet-another-long-password");
async function restart() {
  await runner?.close();
  runner = await buildApp(
    { ...f.stack.env, ...provider.env },
    {
      logger: false,
      secretStore: provider.secretStore,
      nativePushFixture: provider.transport,
    },
  );
  await runner.app.ready();
  return runner.core.jobs;
}
beforeAll(async () => {
  provider = await localNativeProvider();
  f = await startToolApprovalFixture();
  await setRule(f, { mode: "always" });
}, 180000);
afterAll(async () => {
  try {
    await runner?.close();
  } finally {
    try {
      if (f) await stopToolApprovalFixture(f);
    } finally {
      await provider?.stop();
    }
  }
});

it("delivers the current pending decision after a worker restart and skips a closed one", async () => {
  const phone = await asMobile("sam");
  const handle = await registerInstallation(phone);
  // Reusing the exact denied action intentionally does not open another
  // approval. Exercise closure before dispatch with a separate proposal.
  const pending = async () =>
    requiredId(await callFor(f, await seedTurn(f), { text: marker + randomUUID() }));
  try {
    const id = await pending();
    const inbox = async () =>
      InboxList.parse(await ok(phone.request("GET", "/api/v1/approvals-inbox"))).items;
    expect((await inbox()).some((i) => i.type === "approval" && i.approval.id === id)).toBe(true);
    const jobs = await restart();
    expect(await jobs.drain(queue)).toBe(1);
    expect(provider.counts).toMatchObject({ ios: 1, android: 0, wrong: 0, malformed: 0 });
    await ok(decideAs(f, phone, id, "denied"));
    const closed = await pending();
    await ok(decideAs(f, phone, closed, "denied"));
    expect((await inbox()).some((i) => i.type === "approval" && i.approval.id === closed)).toBe(false);
    expect(await jobs.drain(queue)).toBe(1);
    expect(provider.counts.ios).toBe(1);
  } finally {
    await ok(phone.request("POST", installationPath + "/revoke", installationHandle(handle)));
  }
}, 60000);

it("separates real tenants, replaces signer keys, retries a known refusal and keeps the inbox on expiry or terminal rejection", async () => {
  const phone = await asMobile("sam"),
    tablet = await asMobile("eve");
  const apple = testDevice();
  const google = {
    ...testDevice(),
    platform: "android" as const,
    token: "synthetic:" + randomBytes(120).toString("base64url"),
  };
  const first = await registerInstallation(phone, apple),
    second = await registerInstallation(tablet, google);
  const write = async (other = false) => {
    const who = other
      ? { organizationId: f.orgB, userId: f.eveId }
      : { organizationId: f.orgA, userId: f.samId };
    const notice = await f.stack.built.core.db.withTenant(who, (tx) =>
      f.stack.built.core.notices!.write(tx, {
        kind: "reminder",
        title: "Check your notes",
        body: marker,
        userId: who.userId,
      }),
    );
    if (!notice) throw new Error("Missing committed reminder");
    return notice.id;
  };
  const read = async (client: typeof phone, id: string) =>
    (await client.request("GET", "/api/v1/me/notices/" + id)).status;
  const state = async (id: string) =>
    (await f.su.query("select state,attempts from app.native_deliveries where notice_id=$1", [id])).rows;
  const due = () =>
    f.su.query(
      "update pgboss.job set start_after=now()-interval '1 second' where name=$1 and state='retry'",
      [queue],
    );
  const a = await write(),
    b = await write(true);
  expect([await read(phone, a), await read(tablet, b), await read(phone, b), await read(tablet, a)]).toEqual([
    200, 200, 404, 404,
  ]);
  let jobs = await restart();
  const start = provider.counts.ios;
  expect(await jobs.drain(queue)).toBe(2);
  expect(provider.counts).toMatchObject({ ios: start + 1, android: 1, wrong: 0, malformed: 0 });
  for (const id of [a, b]) expect(await state(id)).toEqual([{ state: "sent", attempts: 1 }]);
  provider.rotate();
  provider.outcome("unavailable");
  const retry = await write(true);
  expect(await jobs.drain(queue)).toBe(1);
  expect(await state(retry)).toEqual([{ state: "queued", attempts: 1 }]);
  expect(await read(tablet, retry)).toBe(200);
  provider.outcome("ok");
  jobs = await restart();
  await due();
  expect(await jobs.drain(queue)).toBe(1);
  expect(await state(retry)).toEqual([{ state: "sent", attempts: 2 }]);
  expect(provider.counts.oauth).toBeGreaterThanOrEqual(2);
  const expired = await write();
  provider.outcome("retry");
  await jobs.drain(queue);
  const attempted = provider.counts.ios;
  expect(await state(expired)).toEqual([{ state: "queued", attempts: 1 }]);
  await f.su.query(
    "update app.native_deliveries set expires_at=now()-interval '1 second' where notice_id=$1",
    [expired],
  );
  await due();
  await jobs.drain(queue);
  expect(provider.counts.ios).toBe(attempted);
  expect(await state(expired)).toEqual([{ state: "skipped", attempts: 1 }]);
  const gone = await write(true);
  provider.outcome("gone");
  await jobs.drain(queue);
  expect(await state(gone)).toEqual([{ state: "failed", attempts: 1 }]);
  expect(
    (await tablet.request("POST", installationPath + "/status", installationHandle(second))).status,
  ).toBe(404);
  expect((await phone.request("POST", installationPath + "/status", installationHandle(first))).status).toBe(
    200,
  );
  expect(await read(tablet, gone)).toBe(200);
  expect(await state(await write(true))).toEqual([]);
  expect(provider.counts).toMatchObject({ wrong: 0, malformed: 0 });
  const audit = await f.su.query("select metadata from app.audit_events where action like 'native.%'");
  const safe = JSON.stringify(audit.rows) + f.stack.logs.join("");
  for (const value of [apple.token, google.token, marker, first.proof, second.retireProof])
    expect(safe.includes(value)).toBe(false);
}, 90000);
