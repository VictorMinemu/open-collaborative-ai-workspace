import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  type DeviceGrantReview,
  type DeviceGrantStartResponse,
  DeviceGrantTokenResponse,
  type DeviceProofChallenge,
  DeviceRecoveryChallenge,
  deviceProofBytes,
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  OWN_PAIRING_ROUTE,
  workspaceViewerKey,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { TEST_SETUP_TOKEN, TestClient, WEB_ORIGIN } from "../../testing";
import { eventually } from "../../testing-device";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite } from "../../testing-workzone";
import { PairingStore } from "./pairing";

let stack: DeviceReplicas;
let su: pg.Client;
let admin: TestClient;
let organizationId: string;
const base = "/api/v1/devices/pairings";
const clientId = "ocw-runtime";
const logLines: string[] = [];
let seq = 1;
const ip = () => `127.0.0.${++seq}`;
const core = () => stack.built.core;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

beforeAll(async () => {
  stack = await startDeviceReplicas({
    env: { OCW_TRUST_PROXY: "1", LOG_LEVEL: "debug" },
    logStream: { write: (line) => void logLines.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Fixture administrator",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Device grant fixtures",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body!.organization as { id: string }).id;
}, 180_000);
afterAll(async () => {
  try {
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

async function member() {
  return invite(stack, admin, `pair-${++seq}@example.test`, "Device owner", "developer");
}

async function otherTenant(userId: string) {
  const id = randomUUID();
  await su.query("insert into auth.organization (id,name,slug) values ($1,'Second tenant',$2)", [
    id,
    `o-${id}`,
  ]);
  await su.query("delete from auth.member where user_id=$1", [userId]);
  await su.query("delete from app.org_members where user_id=$1", [userId]);
  await su.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
    id,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Another owner','admin')",
    [id, userId],
  );
  await su.query("update auth.session set active_organization_id=$1 where user_id=$2", [id, userId]);
  return id;
}

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  if (!x) throw new Error("Missing synthetic public key");
  return { publicKey: x, privateKey, fingerprint: digest(Buffer.from(x, "base64url")) };
}

async function target(owner: string, bound = true) {
  const key = keypair();
  const id = randomUUID();
  await su.query(
    `insert into app.devices
       (id,organization_id,owner_user_id,name,platform,token_hash,identity_state,key_generation,key_fingerprint,public_key)
       values ($1,$2,$3,'Existing server','linux',$4,$5,$6,$7,$8)`,
    [
      id,
      organizationId,
      owner,
      bound ? null : digest(randomUUID()),
      bound ? "bound" : "unbound",
      bound ? 3 : 0,
      bound ? key.fingerprint : null,
      bound ? key.publicKey : null,
    ],
  );
  return { id, fingerprint: key.fingerprint };
}

type Form = Record<string, string>;
const form = (key = keypair()) => ({
  client_id: clientId,
  public_key: key.publicKey,
  intent: "new",
  name: "Test server",
  platform: "linux",
  runtime_version: "1.0.0",
});
function postForm(suffix: string, body: Form | string, url = stack.baseUrl, address = ip()) {
  return fetch(url + base + suffix, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      "x-forwarded-for": address,
    },
    body: typeof body === "string" ? body : new URLSearchParams(body).toString(),
  });
}
async function start(extra: Form = {}, key = keypair()) {
  const res = await postForm("", { ...form(key), ...extra });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("pragma")).toBe("no-cache");
  const data = (await res.json()) as DeviceGrantStartResponse;
  return { ...data, key };
}
type Started = Awaited<ReturnType<typeof start>>;
const lookup = (client: TestClient, s: Started) =>
  client.request("POST", `${base}/lookup`, { userCode: s.user_code });
async function review(client: TestClient, s: Started) {
  const result = await lookup(client, s);
  expect(result.status).toBe(200);
  expect(!!result.body?.review).toBe(true);
  return result.body!.review as DeviceGrantReview;
}
function approve(client: TestClient, s: Started, reviewed: unknown, headers?: Record<string, string>) {
  return client.request(
    "POST",
    `${base}/approve`,
    { userCode: s.user_code, name: "Approved server", review: reviewed },
    headers ? { headers } : {},
  );
}
const countByOwner = async (id: string) =>
  (await su.query("select count(*)::int as n from app.device_enrollments where user_id=$1", [id])).rows[0]
    .n as number;

describe("signed device authorization", () => {
  it("keeps the form private, bounded and limited to public device requests over a secure transport", async () => {
    const entry = form();
    const raw = new URLSearchParams(entry).toString();
    for (const body of [
      `${raw}&client%5Fid=other`,
      `${raw}&client_id=${clientId}`,
      `${raw}&organization_id=${randomUUID()}`,
      { ...entry, public_key: "A".repeat(43) },
      { ...entry, client_id: "" },
      { ...entry, client_secret: "invalid" },
      { ...entry, intent: "upgrade" },
      { ...entry, device_id: randomUUID() },
      { ...entry, name: "x".repeat(81) },
    ]) {
      const result = await postForm("", body);
      expect(result.status).toBe(400);
      expect(((await result.json()) as { error: string }).error).toBe("invalid_request");
    }
    expect((await postForm("", `${raw}&padding=${"x".repeat(5000)}`)).status).toBe(413);
    expect((await postForm("", entry, stack.baseUrl, "198.51.100.1")).status).toBe(400);
    expect((await postForm("/approve", entry)).status).toBe(415);
    expect((await new TestClient(stack.baseUrl).request("POST", base, entry)).status).toBe(400);
    const s = await start();
    expect(s.expires_in).toBe(600);
    expect(s.interval).toBe(5);
    expect(s.verification_uri).toBe(`${WEB_ORIGIN}/settings/devices?add=server`);
    expect(s.device_code.length).toBe(43);
    expect(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(s.user_code)).toBe(true);
    const record = await core().bus.pub.get(`ocw:pair:v1:dc:${digest(s.device_code)}`);
    expect(!!record).toBe(true);
    for (const value of [s.user_code, s.user_code.replace("-", ""), s.device_code]) {
      expect(record!.includes(value)).toBe(false);
      expect(logLines.some((line) => line.includes(value))).toBe(false);
    }
  });

  it("pins a reviewed machine, client and fingerprint to the signed-in organization, with no approval on lookup", async () => {
    const owner = await member();
    const outsider = await member();
    const organizationB = await otherTenant(outsider.userId);
    const s = await start();
    expect((await lookup(new TestClient(stack.baseUrl), s)).status).toBe(401);
    expect((await approve(owner.client, s, undefined)).status).toBe(400);
    const seen = await review(owner.client, s);
    expect(seen.intent).toBe("new");
    expect(seen.organizationId).toBe(organizationId);
    expect(seen.ownerUserId).toBe(owner.userId);
    expect(seen.clientId).toBe(clientId);
    expect(seen.fingerprint === s.key.fingerprint).toBe(true);
    expect(seen.machine).toEqual({ name: "Test server", platform: "linux", runtimeVersion: "1.0.0" });
    expect(await countByOwner(owner.userId)).toBe(0);
    expect((await approve(owner.client, s, seen, { origin: "https://other.example.test" })).status).toBe(403);
    expect((await approve(outsider.client, s, seen)).status).toBe(404);
    for (const change of [
      { clientId: "other" },
      { fingerprint: keypair().fingerprint },
      { machine: { ...seen.machine, name: "Another" } },
      { organizationId: organizationB },
      { reviewId: randomUUID() },
    ])
      expect((await approve(owner.client, s, { ...seen, ...change })).status).toBe(400);
    expect((await approve(owner.client, s, seen)).status).toBe(200);
    const { rows } = await su.query(
      "select organization_id,user_id,intent,client_id,candidate_fingerprint,consumed_at from app.device_enrollments where user_id=$1",
      [owner.userId],
    );
    expect(rows.length).toBe(1);
    expect(rows[0].organization_id).toBe(organizationId);
    expect(rows[0].intent).toBe("new");
    expect(rows[0].client_id).toBe(clientId);
    expect(rows[0].candidate_fingerprint === s.key.fingerprint).toBe(true);
    expect(rows[0].consumed_at).toBeNull();
    const theirRequest = await start();
    const theirReview = await review(outsider.client, theirRequest);
    expect(theirReview.organizationId).toBe(organizationB);
    expect((await approve(outsider.client, theirRequest, theirReview)).status).toBe(200);
  });

  it("lets the installed app approve only the new computer whose key it holds (ADR-0185)", async () => {
    const owner = await member();
    const me = MeResponse.parse((await owner.client.request("GET", "/api/v1/me")).body);
    const headers = {
      origin: INSTALLED_WORKSPACE_ORIGIN,
      "x-ocw-client": "desktop",
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": workspaceViewerKey({
        userId: me.user.id,
        organizationId: me.organization.id,
        sessionId: me.sessionId,
      }),
    };
    const own = (s: Started, change: object = {}, extra: object = {}) =>
      owner.client.request(
        "POST",
        OWN_PAIRING_ROUTE,
        { userCode: s.user_code, fingerprint: s.key.fingerprint, name: "Laptop", ...change },
        { headers: { ...headers, ...extra } },
      );
    const s = await start({ client_id: "ocw-desktop" });
    // Another key, a browser, another viewer and a server's own request never pass.
    expect((await own(s, { fingerprint: keypair().fingerprint })).status).toBe(404);
    expect(
      (
        await owner.client.request("POST", OWN_PAIRING_ROUTE, {
          userCode: s.user_code,
          fingerprint: s.key.fingerprint,
          name: "Laptop",
        })
      ).status,
    ).toBe(403);
    expect((await own(s, {}, { "x-ocw-viewer": `${headers["x-ocw-viewer"]}x` })).status).toBe(403);
    const server = await start();
    expect((await own(server)).status).toBe(404);
    const existing = await target(owner.userId);
    const replace = await start({
      client_id: "ocw-desktop",
      intent: "replace_lost_key",
      device_id: existing.id,
    });
    expect((await own(replace)).status).toBe(404);
    expect(await countByOwner(owner.userId)).toBe(0);

    expect((await own(s)).status).toBe(200);
    expect(await countByOwner(owner.userId)).toBe(1);
    expect((await own(s)).status).toBe(404);
    // Someone who may not add a computer cannot do it from the app either.
    const next = await start({ client_id: "ocw-desktop" });
    await su.query("update app.org_members set role='standard' where user_id=$1", [owner.userId]);
    expect((await own(next)).status).toBe(403);
    expect(await countByOwner(owner.userId)).toBe(1);
  });

  it("rejects a decision after device.pair is removed", async () => {
    const owner = await member();
    const s = await start();
    const seen = await review(owner.client, s);
    await su.query("update app.org_members set role='standard' where user_id=$1", [owner.userId]);
    expect((await approve(owner.client, s, seen)).status).toBe(403);
    expect((await lookup(owner.client, s)).status).toBe(403);
    expect(await countByOwner(owner.userId)).toBe(0);
  });

  it("lets only the current owner review an exact unbound upgrade or bound replacement", async () => {
    const owner = await member();
    const peer = await member();
    await otherTenant(peer.userId);
    for (const intent of ["upgrade", "replace_lost_key"]) {
      const existing = await target(owner.userId, intent === "replace_lost_key");
      const s = await start({ intent, device_id: existing.id });
      const absent = await start({ intent, device_id: randomUUID() });
      expect(Object.keys(s).sort()).toEqual(Object.keys(absent).sort());
      expect((await lookup(owner.client, absent)).status).toBe(404);
      for (const client of [admin, peer.client]) expect((await lookup(client, s)).status).toBe(404);
      const seen = await review(owner.client, s);
      if (seen.intent === "new") throw new Error("Expected target");
      expect(seen.intent).toBe(intent);
      expect(seen.deviceId).toBe(existing.id);
      expect(seen.targetName).toBe("Existing server");
      expect(seen.generation).toBe(intent === "upgrade" ? 0 : 3);
      expect(seen.nextGeneration).toBe(seen.generation + 1);
      if (seen.intent === "replace_lost_key") expect(seen.oldFingerprint === existing.fingerprint).toBe(true);
      expect((await approve(admin, s, seen)).status).toBe(404);
      expect((await approve(owner.client, s, { ...seen, deviceId: randomUUID() })).status).toBe(400);
      expect((await approve(owner.client, s, seen)).status).toBe(200);
    }
    expect(await countByOwner(owner.userId)).toBe(2);
  });

  it("refuses stale, revoked or substituted targets between review and explicit approval", async () => {
    const owner = await member();
    for (const update of ["key_generation=4", "revoked_at=now()", "name='Renamed'"]) {
      const existing = await target(owner.userId);
      const s = await start({ intent: "replace_lost_key", device_id: existing.id });
      const seen = await review(owner.client, s);
      await su.query(`update app.devices set ${update} where id=$1`, [existing.id]);
      const result = await approve(owner.client, s, seen);
      expect([400, 404]).toContain(result.status);
      expect((await lookup(owner.client, s)).status).toBe(404);
    }
    expect(await countByOwner(owner.userId)).toBe(0);
  });
});

const pollKey = (s: Started) => `ocw:pair:v1:poll:${digest(s.device_code)}`;
const grantKey = (g: DeviceGrantTokenResponse) => `ocw:pair:v1:grant:${digest(g.access_token)}`;
// Advance just this synthetic request to its next poll. Do not change either expiry or clock globally.
async function due(s: Started) {
  await core().bus.pub.hSet(pollKey(s), "next", String(Date.now() - 1));
}
const pollForm = (s: Started) => ({
  client_id: clientId,
  device_code: s.device_code,
  grant_type: "urn:ietf:params:oauth:grant-type:device_code",
});
async function poll(s: Started, url = stack.baseUrl) {
  return postForm("/token", pollForm(s), url);
}
async function oauthError(result: Response, error: string) {
  expect(result.status).toBe(400);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.get("pragma")).toBe("no-cache");
  const data = (await result.json()) as Record<string, unknown>;
  expect(Object.keys(data)).toEqual(["error"]);
  expect(data.error).toBe(error);
}
async function approved(owner: TestClient, extra: Form = {}) {
  const s = await start(extra);
  const seen = await review(owner, s);
  expect((await approve(owner, s, seen)).status).toBe(200);
  return s;
}
async function readGrant(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("pragma")).toBe("no-cache");
  const parsed = DeviceGrantTokenResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error("Unexpected bootstrap response");
  return parsed.data;
}
async function grant(s: Started) {
  await due(s);
  return readGrant(await poll(s));
}
function signProof(c: DeviceProofChallenge, key: Started["key"]) {
  return {
    version: 1 as const,
    algorithm: "Ed25519" as const,
    signature: sign(null, deviceProofBytes(c), key.privateKey).toString("base64url"),
  };
}
function complete(g: DeviceGrantTokenResponse, proof: unknown, url = stack.baseUrl, token = g.access_token) {
  return new TestClient(url).request(
    "POST",
    `${base}/complete`,
    { challengeId: g.challenge.challengeId, proof },
    { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip() } },
  );
}
async function linkStatus(token: string) {
  const socket = new WebSocket(`${stack.baseUrl.replace(/^http/u, "ws")}/runtime/ws`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return new Promise<number>((resolve, reject) => {
    socket.once("open", () => {
      socket.close();
      resolve(101);
    });
    socket.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    socket.once("error", reject);
  });
}
const enrollments = async (userId: string) =>
  (await su.query("select intent,consumed_at from app.device_enrollments where user_id=$1", [userId])).rows;
const owned = async (userId: string) =>
  (
    await su.query(
      "select id,name,platform,identity_state,key_generation,key_fingerprint,token_hash from app.devices where owner_user_id=$1",
      [userId],
    )
  ).rows;

describe("poll and one-use signed completion", () => {
  it("rejects malformed grants and permanently adds five seconds on each early poll, including after approval", async () => {
    const owner = await member();
    const s = await start();
    const valid = pollForm(s);
    const invalidForms: Array<Form | string> = [
      { device_code: s.device_code, client_id: clientId },
      { grant_type: valid.grant_type, device_code: s.device_code },
      { ...valid, grant_type: "refresh_token" },
      `${new URLSearchParams(valid).toString()}&device_code=invalid`,
    ];
    for (const invalid of invalidForms)
      await oauthError(await postForm("/token", invalid), "invalid_request");
    await oauthError(await postForm("/token", { ...valid, client_id: "other" }), "invalid_grant");
    await oauthError(await poll(s), "slow_down");
    expect(await core().bus.pub.hGet(pollKey(s), "interval")).toBe("10");
    await oauthError(await poll(s), "slow_down");
    expect(await core().bus.pub.hGet(pollKey(s), "interval")).toBe("15");
    await due(s);
    await oauthError(await poll(s), "authorization_pending");
    const seen = await review(owner.client, s);
    expect((await approve(owner.client, s, seen)).status).toBe(200);
    await oauthError(await poll(s), "slow_down");
    expect(await core().bus.pub.hGet(pollKey(s), "interval")).toBe("20");
    expect((await grant(s)).token_type).toBe("Bearer");
    await oauthError(await poll(s), "invalid_grant");
    expect((await owned(owner.userId)).length).toBe(0);
  });

  it("denies only a reviewed request, expires unknown state and never promotes a JSON poll", async () => {
    const owner = await member();
    const s = await start();
    const seen = await review(owner.client, s);
    expect((await owner.client.request("POST", `${base}/deny`, { userCode: s.user_code })).status).toBe(400);
    expect(
      (await owner.client.request("POST", `${base}/deny`, { userCode: s.user_code, review: seen })).status,
    ).toBe(200);
    await due(s);
    await oauthError(await poll(s), "access_denied");
    const absent = await start();
    await core().bus.pub.del(`ocw:pair:v1:dc:${digest(absent.device_code)}`);
    await oauthError(await poll(absent), "expired_token");
    const active = await approved(owner.client);
    const json = await new TestClient(stack.baseUrl).request("POST", `${base}/token`, {
      deviceCode: active.device_code,
    });
    expect(json.status).toBe(400);
    expect(json.body?.deviceToken === undefined).toBe(true);
    expect((await owned(owner.userId)).length).toBe(0);
  });

  it("enrolls the approved machine once, refuses a bootstrap on the Device Link and leaves no bearer or log material", async () => {
    const owner = await member();
    const s = await approved(owner.client);
    // Exercise a real first interval as well as the controlled deadline cases above.
    await new Promise((resolve) => setTimeout(resolve, 5100));
    const g = await readGrant(await poll(s));
    expect(g.expires_in).toBeLessThanOrEqual(60);
    expect(g.challenge.ownerUserId).toBe(owner.userId);
    expect(g.challenge.organizationId).toBe(organizationId);
    expect(g.challenge.purpose).toBe("new");
    expect(g.challenge.fingerprint === s.key.fingerprint).toBe(true);
    const entry = await core().bus.pub.get(grantKey(g));
    expect(!!entry && !entry.includes(g.access_token)).toBe(true);
    const auth = { authorization: `Bearer ${g.access_token}` };
    expect(
      (await fetch(`${stack.baseUrl}/api/v1/devices/token`, { method: "POST", headers: auth })).status,
    ).toBe(401);
    expect(await linkStatus(g.access_token)).toBe(401);
    expect((await fetch(`${stack.baseUrl}/api/v1/me`, { headers: auth })).status).toBe(401);
    const signature = signProof(g.challenge, s.key);
    expect((await complete(g, signature, stack.baseUrl, await owner.client.token())).status).toBe(400);
    const result = await complete(g, signature);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.body).toEqual({
      organizationId,
      deviceId: g.device_id,
      generation: 1,
      recoveryId: g.challenge.approvalId,
    });
    expect((await complete(g, signature)).status).toBe(400);
    const rows = await owned(owner.userId);
    expect(rows.length).toBe(1);
    expect(rows[0].name).toBe("Approved server");
    expect(rows[0].platform).toBe("linux");
    expect(rows[0].key_generation).toBe(1);
    expect(rows[0].key_fingerprint === s.key.fingerprint).toBe(true);
    expect(rows[0].token_hash).toBeNull();
    expect((await enrollments(owner.userId))[0].consumed_at !== null).toBe(true);
    const audit = JSON.stringify(
      (await su.query("select * from app.audit_events where actor_id=$1", [owner.userId])).rows,
    );
    for (const sensitive of [
      s.device_code,
      s.user_code,
      s.key.publicKey,
      s.key.fingerprint,
      signature.signature,
      g.challenge.nonce,
      g.access_token,
    ]) {
      expect(logLines.some((line) => line.includes(sensitive))).toBe(false);
      expect(audit.includes(sensitive)).toBe(false);
    }
  }, 20_000);

  it("burns a challenge on a bad proof, disallows proof substitution and refuses a changed approval", async () => {
    const owner = await member();
    const first = await approved(owner.client);
    const second = await approved(owner.client);
    const a = await grant(first),
      b = await grant(second);
    expect((await complete(a, signProof(a.challenge, second.key))).status).toBe(400);
    expect((await complete(a, signProof(a.challenge, first.key))).status).toBe(400);
    expect((await complete(b, signProof(a.challenge, first.key))).status).toBe(400);
    const changed = await approved(owner.client);
    const g = await grant(changed);
    await su.query("update app.device_enrollments set client_id='changed' where approval_id=$1", [
      g.challenge.approvalId,
    ]);
    expect((await complete(g, signProof(g.challenge, changed.key))).status).toBe(400);
    expect((await owned(owner.userId)).length).toBe(0);
    expect((await enrollments(owner.userId)).every((r) => r.consumed_at === null)).toBe(true);
  });

  it("rechecks permission at completion and gives competing polls and proofs at most one winner", async () => {
    const owner = await member();
    const s = await approved(owner.client);
    await due(s);
    const polls = await Promise.all([poll(s), poll(s)]);
    expect(polls.map((r) => r.status).sort()).toEqual([200, 400]);
    const g = await readGrant(polls.find((r) => r.status === 200)!);
    const signature = signProof(g.challenge, s.key);
    const activations = await Promise.all([complete(g, signature), complete(g, signature)]);
    expect(activations.map((r) => r.status).sort()).toEqual([200, 400]);
    const second = await approved(owner.client);
    const rejected = await grant(second);
    await su.query("update app.org_members set role='standard' where user_id=$1", [owner.userId]);
    expect((await complete(rejected, signProof(rejected.challenge, second.key))).status).toBe(400);
    expect((await owned(owner.userId)).length).toBe(1);
  });

  it("will not accept an upgrade proof as a lost-key replacement", async () => {
    const owner = await member();
    const existing = await target(owner.userId);
    const s = await approved(owner.client, { intent: "replace_lost_key", device_id: existing.id });
    const g = await grant(s);
    const c = g.challenge;
    if (c.purpose !== "replace_lost_key") throw new Error("Expected a separate lost-key challenge");
    const { oldFingerprint: _, nextGeneration: __, ...fields } = c;
    const other = signProof({ ...fields, purpose: "upgrade", generation: 1 }, s.key);
    expect((await complete(g, other)).status).toBe(400);
    expect((await owned(owner.userId))[0].key_generation).toBe(3);
  });
});

const stateKey = (s: Started) => `ocw:pair:v1:dc:${digest(s.device_code)}`;
const recoveryInput = (g: DeviceGrantTokenResponse) => {
  const c = g.challenge;
  return {
    organizationId: c.organizationId,
    ownerUserId: c.ownerUserId,
    clientId: c.clientId,
    deviceId: g.device_id,
    generation: c.purpose === "replace_lost_key" ? c.nextGeneration : 1,
    approvalId: c.approvalId,
    fingerprint: c.fingerprint,
  };
};
async function challengeFor(g: DeviceGrantTokenResponse, changes: Record<string, unknown> = {}) {
  const input = { ...recoveryInput(g), ...changes };
  const response = await new TestClient(stack.peer.baseUrl).request(
    "POST",
    `${base}/recover/challenge`,
    input,
    { headers: { "x-forwarded-for": ip() } },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const parsed = DeviceRecoveryChallenge.safeParse(response.body);
  if (!parsed.success) throw new Error("Unexpected recovery challenge");
  const c = parsed.data;
  for (const [field, value] of Object.entries(input))
    expect(Object.is(Reflect.get(c, field), value)).toBe(true);
  expect(c.purpose).toBe("recovery");
  expect(c.nonce !== g.challenge.nonce).toBe(true);
  return c;
}
function recover(
  c: DeviceRecoveryChallenge,
  key: Started["key"],
  url = stack.baseUrl,
  proof = signProof(c, key),
) {
  return new TestClient(url).request(
    "POST",
    `${base}/recover`,
    { challengeId: c.challengeId, proof, publicKey: key.publicKey },
    { headers: { "x-forwarded-for": ip() } },
  );
}

const bindingCount = async (deviceId: string) =>
  (
    await su.query(
      "select count(*)::int as n from app.audit_events where device_id=$1 and action='device.identity_bound'",
      [deviceId],
    )
  ).rows[0].n as number;

async function references(id: string, userId: string) {
  const project = randomUUID(),
    session = randomUUID(),
    conversation = randomUUID();
  await su.query(
    "insert into app.projects (id,organization_id,device_id,local_id,name) values ($1,$2,$3,'main','Fixture')",
    [project, organizationId, id],
  );
  const other = (await member()).userId;
  await su.query(
    "insert into app.device_grants (organization_id,device_id,principal_kind,principal_id,max_mode,created_by) values ($1,$2,'user',$3,'plan',$4)",
    [organizationId, id, other, userId],
  );
  await su.query(
    "insert into app.conversations (id,organization_id,kind,name) values ($1,$2,'work_session','Fixture')",
    [conversation, organizationId],
  );
  await su.query(
    "insert into app.work_sessions (id,organization_id,conversation_id,project_id,device_id,title,created_by,status) values ($1,$2,$3,$4,$5,'Fixture',$6,'idle')",
    [session, organizationId, conversation, project, id, userId],
  );
  return async () =>
    (
      await su.query(
        `select to_jsonb(p) as project,to_jsonb(s) as session,to_jsonb(g) as grant_row from app.projects p
    join app.work_sessions s on s.project_id=p.id and s.device_id=p.device_id
    join app.device_grants g on g.device_id=p.device_id where p.device_id=$1`,
        [id],
      )
    ).rows;
}

describe("shared grants, competing replicas and recovery", () => {
  it("approves, redeems and finalizes at most once across replicas and recovers a lost new-device response", async () => {
    const owner = await member();
    const s = await start();
    const seen = await review(owner.client, s);
    const decisions = await Promise.all([
      approve(owner.client, s, seen),
      approve(stack.clientOnPeer(owner.client), s, seen),
    ]);
    expect(decisions.map((d) => d.status).sort()).toEqual([200, 409]);
    expect(await countByOwner(owner.userId)).toBe(1);
    expect(
      (
        await su.query(
          "select count(*)::int as n from app.audit_events where actor_id=$1 and action='device.pairing_approved'",
          [owner.userId],
        )
      ).rows[0].n,
    ).toBe(1);
    await due(s);
    const polls = await Promise.all([poll(s), poll(s, stack.peer.baseUrl)]);
    expect(polls.map((r) => r.status).sort()).toEqual([200, 400]);
    const g = await readGrant(polls.find((r) => r.status === 200)!);
    const proof = signProof(g.challenge, s.key);
    const finals = await Promise.all([complete(g, proof), complete(g, proof, stack.peer.baseUrl)]);
    expect(finals.map((r) => r.status).sort()).toEqual([200, 400]);
    await core().bus.pub.del([stateKey(s), pollKey(s)]);
    const c = await challengeFor(g);
    const attempts = await Promise.all([recover(c, s.key), recover(c, s.key, stack.peer.baseUrl)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = attempts.find((r) => r.status === 200)!;
    expect(winner.body).toEqual({
      organizationId,
      deviceId: g.device_id,
      generation: 1,
      recoveryId: g.challenge.approvalId,
    });
    expect((await owned(owner.userId)).length).toBe(1);
    expect(await bindingCount(g.device_id)).toBe(1);
  });

  it.each(["new", "upgrade", "replace_lost_key"] as const)(
    "confirms only an expired unconsumed %s approval for fresh owner review",
    async (intent) => {
      const owner = await member();
      const existing =
        intent === "new" ? undefined : await target(owner.userId, intent === "replace_lost_key");
      const input: Form = existing ? { intent, device_id: existing.id } : {};
      const s = await approved(owner.client, input);
      const g = await grant(s);
      expect((await recover(await challengeFor(g), s.key)).status).toBe(400);
      await su.query("update app.device_enrollments set expires_at=clock_timestamp() where approval_id=$1", [
        g.challenge.approvalId,
      ]);
      for (const wrong of [
        { organizationId: randomUUID() },
        { ownerUserId: randomUUID() },
        { clientId: "another-client" },
        { generation: 5 },
        ...(existing ? [{ deviceId: randomUUID() }] : []),
      ])
        expect((await recover(await challengeFor(g, wrong), s.key)).status).toBe(400);
      const c = await challengeFor(g);
      const expired = await recover(c, s.key);
      expect(expired.status).toBe(409);
      expect(expired.body).toEqual({
        error: "approval_expired",
        approvalId: g.challenge.approvalId,
        challengeId: c.challengeId,
        intent,
      });
      expect((await recover(c, s.key)).status).toBe(400);
      expect((await complete(g, signProof(g.challenge, s.key))).status).toBe(400);
      expect((await enrollments(owner.userId))[0].consumed_at).toBeNull();
      expect(await bindingCount(g.device_id)).toBe(0);
      const fresh = await start(input, s.key);
      expect((await approve(owner.client, fresh, await review(owner.client, fresh))).status).toBe(200);
      const next = await grant(fresh);
      expect((await complete(next, signProof(next.challenge, fresh.key))).status).toBe(200);
      if (existing) expect(next.device_id).toBe(existing.id);
      expect(await bindingCount(next.device_id)).toBe(1);
    },
  );

  it("recovers a committed binding after approval expiry even when the completion reply was lost", async () => {
    const owner = await member();
    const s = await approved(owner.client);
    const g = await grant(s);
    expect((await complete(g, signProof(g.challenge, s.key))).status).toBe(200);
    await su.query("update app.device_enrollments set expires_at=clock_timestamp() where approval_id=$1", [
      g.challenge.approvalId,
    ]);
    const reply = await recover(await challengeFor(g), s.key);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ deviceId: g.device_id, recoveryId: g.challenge.approvalId });
    expect(await bindingCount(g.device_id)).toBe(1);
  });

  it("provides no lookup oracle before a fresh proof and refuses substituted, replayed or revoked recovery", async () => {
    const owner = await member();
    const s = await approved(owner.client);
    const g = await grant(s);
    const initial = await challengeFor(g);
    expect((await recover(initial, s.key)).status).toBe(400);
    const original = signProof(g.challenge, s.key);
    expect((await complete(g, original)).status).toBe(200);
    const wrong = keypair();
    const absent = await challengeFor(g, {
      approvalId: randomUUID(),
      deviceId: randomUUID(),
      ownerUserId: randomUUID(),
      organizationId: randomUUID(),
    });
    expect((await recover(absent, s.key)).status).toBe(400);
    for (const change of [
      { clientId: "other" },
      { organizationId: randomUUID() },
      { generation: 2 },
      { ownerUserId: randomUUID() },
      { deviceId: randomUUID() },
    ]) {
      const altered = await challengeFor(g, change);
      expect((await recover(altered, s.key)).status).toBe(400);
    }
    const other = await challengeFor(g, { fingerprint: wrong.fingerprint });
    expect((await recover(other, wrong)).status).toBe(400);
    const fresh = await challengeFor(g);
    expect((await recover(fresh, s.key, stack.baseUrl, original)).status).toBe(400);
    expect((await recover(fresh, s.key)).status).toBe(400);
    const lost = await challengeFor(g);
    await su.query("update app.devices set revoked_at=now() where id=$1", [g.device_id]);
    expect((await recover(lost, s.key)).status).toBe(400);
  });

  it.each(["upgrade", "replace_lost_key"] as const)(
    "serializes two approved %s candidates under the actual target lock",
    async (intent) => {
      const owner = await member();
      const existing = await target(owner.userId, intent === "replace_lost_key");
      const read = await references(existing.id, owner.userId);
      const before = await read();
      expect(before.length).toBe(1);
      const a = await approved(owner.client, { intent, device_id: existing.id });
      const b = await approved(owner.client, { intent, device_id: existing.id });
      const first = await grant(a),
        second = await grant(b);
      const outcomes = await stack.withLockedDevice(existing.id, async (lock) => {
        const racing = Promise.all([
          complete(first, signProof(first.challenge, a.key)),
          complete(second, signProof(second.challenge, b.key), stack.peer.baseUrl),
        ]);
        try {
          await lock.waitForWaiters(2);
        } finally {
          await lock.release();
          await racing;
        }
        return racing;
      });
      expect(outcomes.map((r) => r.status).sort()).toEqual([200, 400]);
      const [won, winningKey, lost, losingKey] =
        outcomes[0].status === 200
          ? ([first, a.key, second, b.key] as const)
          : ([second, b.key, first, a.key] as const);
      const generation = intent === "upgrade" ? 1 : 4;
      expect((await recover(await challengeFor(lost), losingKey)).status).toBe(400);
      expect((await recover(await challengeFor(won), losingKey)).status).toBe(400);
      const result = await recover(await challengeFor(won), winningKey);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        organizationId,
        deviceId: existing.id,
        generation,
        recoveryId: won.challenge.approvalId,
      });
      const rows = await owned(owner.userId);
      expect(rows.length).toBe(1);
      expect(rows[0].key_generation).toBe(generation);
      expect(rows[0].key_fingerprint === winningKey.fingerprint).toBe(true);
      expect(rows[0].name).toBe("Existing server");
      expect(rows[0].token_hash).toBeNull();
      expect((await enrollments(owner.userId)).filter((r) => r.consumed_at !== null).length).toBe(1);
      expect(await bindingCount(existing.id)).toBe(1);
      // The previous link has retired. Preserve every reference and grant, and
      // park the live session until the new identity reports its inventory.
      expect(before[0].session).toMatchObject({ status: "idle", offline_since: null });
      const after = await read();
      expect(after).toEqual([
        {
          ...before[0],
          session: {
            ...before[0].session,
            status: "host_offline",
            offline_since: expect.any(String),
            updated_at: expect.any(String),
          },
        },
      ]);
      expect(Date.parse(after[0].session.updated_at)).toBeGreaterThanOrEqual(
        Date.parse(before[0].session.updated_at),
      );
      expect(Date.parse(after[0].session.offline_since)).toBeGreaterThanOrEqual(
        Date.parse(after[0].session.updated_at),
      );
      expect(await stack.peer.built.core.jobs.drain("device.reconcile_sessions")).toBeGreaterThanOrEqual(1);
      expect(await read()).toEqual(after);
    },
    20_000,
  );

  it("never issues against an uncommitted decision and compensates a failed approval", async () => {
    const owner = await member();
    const s = await start();
    const seen = await review(owner.client, s);
    const db = core().db;
    const original = db.withTenant;
    let pending = false;
    db.withTenant = (async (ctx: Parameters<typeof original>[0], fn: Parameters<typeof original>[1]) =>
      original.call(db, ctx, async (tx, afterCommit) => {
        const result = await fn(tx, afterCommit);
        const raw = await core().bus.pub.get(stateKey(s));
        if (!pending && raw && JSON.parse(raw).status === "approved") {
          await due(s);
          const res = await poll(s, stack.peer.baseUrl);
          pending =
            res.status === 400 && ((await res.json()) as { error: string }).error === "authorization_pending";
          throw new Error("Synthetic pre-commit failure");
        }
        return result;
      })) as typeof original;
    try {
      const result = await approve(owner.client, s, seen);
      expect([500, 503]).toContain(result.status);
    } finally {
      db.withTenant = original;
    }
    expect(pending).toBe(true);
    expect(await countByOwner(owner.userId)).toBe(0);
    expect((await approve(stack.clientOnPeer(owner.client), s, seen)).status).toBe(200);
    expect(await countByOwner(owner.userId)).toBe(1);
  });

  it("expires or loses a grant without replacement, and fails closed on missing proof and unavailable storage", async () => {
    const owner = await member();
    const s = await approved(owner.client);
    const g = await grant(s);
    expect((await complete(g, undefined)).status).toBe(400);
    const ttl = await core().bus.pub.pTTL(grantKey(g));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
    await core().bus.pub.pExpire(grantKey(g), 1);
    await eventually(async () => (await core().bus.pub.exists(grantKey(g))) === 0);
    expect((await complete(g, signProof(g.challenge, s.key))).status).toBe(400);
    await oauthError(await poll(s), "invalid_grant");

    const lost = await approved(owner.client);
    const lostGrant = await grant(lost);
    await core().bus.pub.del(grantKey(lostGrant));
    expect((await complete(lostGrant, signProof(lostGrant.challenge, lost.key))).status).toBe(400);
    expect((await recover(await challengeFor(lostGrant), lost.key)).status).toBe(400);
    const offline = await approved(owner.client);
    const blocked = await grant(offline);
    const outage = vi
      .spyOn(core().bus.pub, "getDel")
      .mockRejectedValueOnce(new Error("Synthetic storage outage"));
    try {
      expect((await complete(blocked, signProof(blocked.challenge, offline.key))).status).toBe(503);
    } finally {
      outage.mockRestore();
    }
    expect((await owned(owner.userId)).length).toBe(0);
    expect((await enrollments(owner.userId)).every((r) => r.consumed_at === null)).toBe(true);
  });

  it("rolls back a failed tenant activation and invalidates a stale target after approval", async () => {
    const owner = await member();
    const existing = await target(owner.userId);
    const extra = { intent: "replace_lost_key", device_id: existing.id };
    const s = await approved(owner.client, extra);
    const g = await grant(s);
    await su.query(
      "alter table app.audit_events add constraint reject_binding check (action <> 'device.identity_bound') not valid",
    );
    try {
      expect((await complete(g, signProof(g.challenge, s.key))).status).toBe(503);
    } finally {
      await su.query("alter table app.audit_events drop constraint reject_binding");
    }
    expect((await complete(g, signProof(g.challenge, s.key))).status).toBe(400);
    expect((await recover(await challengeFor(g), s.key)).status).toBe(400);
    const next = await approved(owner.client, extra);
    const nextGrant = await grant(next);
    await su.query("update app.devices set revoked_at=now() where id=$1", [existing.id]);
    expect((await complete(nextGrant, signProof(nextGrant.challenge, next.key))).status).toBe(400);
    expect((await owned(owner.userId))[0].key_generation).toBe(3);
    expect(await bindingCount(existing.id)).toBe(0);
    expect((await enrollments(owner.userId)).every((r) => r.consumed_at === null)).toBe(true);
  });

  it("rejects foreign, expired and stale versions and keeps the legacy namespace isolated", async () => {
    const owner = await member();
    const legacy = await new TestClient(stack.baseUrl).request("POST", base, {
      name: "Old client",
      platform: "linux",
    });
    expect(legacy.status).toBe(200);
    const s = await start();
    await oauthError(
      await postForm("/token", { ...pollForm(s), device_code: legacy.body!.deviceCode as string }),
      "expired_token",
    );
    const old = new PairingStore(stack.peer.built.core.bus.pub);
    expect((await old.byUserCode(s.user_code.replace("-", ""))) === null).toBe(true);
    expect((await old.byDeviceCodeHash(digest(s.device_code))) === null).toBe(true);
    for (const version of [0, 2]) {
      const unknown = await start();
      const raw = await core().bus.pub.get(stateKey(unknown));
      await core().bus.pub.set(stateKey(unknown), JSON.stringify({ ...JSON.parse(raw!), version }), {
        expiration: { type: "EX", value: 30 },
      });
      expect((await lookup(owner.client, unknown)).status).toBe(404);
      await oauthError(await poll(unknown), "expired_token");
    }
    await core().bus.pub.pExpire(stateKey(s), 1);
    await eventually(async () => (await core().bus.pub.exists(stateKey(s))) === 0);
    expect((await lookup(owner.client, s)).status).toBe(404);
    await oauthError(await poll(s), "expired_token");
    expect(await countByOwner(owner.userId)).toBe(0);
  });
});
