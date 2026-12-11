import { createHash, randomUUID } from "node:crypto";
import type { FileRef } from "@ocw/contracts";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BuiltApp, buildApp } from "../../app";
import { PREVIEW_PATH } from "../../lib/preview-host";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { mintPreviewToken, previewKey } from "./preview-token";

/**
 * 07.25-27 (AGS3-04, AGS3-08; D-13, D-14, D-15, D-34, D-35, D-37): the isolated HTML preview. A signed-in reader mints
 * a 120 s capability token (`POST /api/v1/files/preview-token { ref }`); the frame fetches `GET /api/v1/files/preview?t=`
 * without any session, the route re-decides the file as the token's user and serves the bytes under a CSP whose
 * `sandbox` gives the document an opaque origin with no network. Real PostgreSQL + Redis + Garage + the fake sandboxd.
 *
 * Cast: Sam is the stack's `sam` and owns the personal bot Nova (created here), whose DM he writes in; Ana is the
 * stack's second member client (`alex`); the organization-B member is the stack's `eve`; the stack's admin client
 * (`victor`) creates channels and deactivates members.
 */

const TRUSTED = "http://localhost:3998";
const API_ORIGIN = "http://localhost:4999";
const CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; " +
  `frame-ancestors http://localhost:3999 ${TRUSTED}; base-uri 'none'`;
const CHART = Buffer.from(
  '<!doctype html><html><body><div id="c"></div><script>document.getElementById("c").textContent = "42";</script></body></html>',
);

const PREVIEW_ORIGIN = "http://preview.localhost:4998";
const PREVIEW_HOST = "preview.localhost:4998";
const API_HOST = "localhost:4999";
const ANA_PAGE = Buffer.from("<!doctype html><p>Ana's own page</p>");
const MOCKUP = Buffer.from("<!doctype html><p>the shared mockup</p>");
const REPORT_V1 = "<!doctype html><h1>Report</h1><p>v1</p>";
const REPORT_V2 = "<!doctype html><h1>Report</h1><p>v2</p>";
const BIG = Buffer.concat([
  Buffer.from("<!doctype html><pre>"),
  Buffer.alloc(2 * 1024 * 1024 + 1 - 20, 0x78),
]);
const NOTES = Buffer.from("# Notes\n\nnot a page\n");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

let storage: TestStorage;
let s: SandboxStack;
let nova: string;
let novaDm: string;
let anaDm: string;
let room: string;
let key: Buffer;
const ids = {} as { chart: string; anaPage: string; mockup: string; big: string; notes: string };
/** Every minted token, for the log scan. */
const minted: string[] = [];

async function sendFile(who: TestClient, conversationId: string, name: string, type: string, bytes: Buffer) {
  const attachmentId = await uploadAttachment(who, conversationId, { name, type, bytes });
  await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  return attachmentId;
}

/** A file written straight into the fake sandboxd (the bot's workspace), as the bot would have. */
async function seed(agentId: string, path: string, content: string) {
  const res = await fetch(`${s.sandboxd.url}/v1/files/write`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.sandboxd.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      target: { orgId: s.orgA, agentId },
      path,
      content,
      encoding: "utf8",
      mode: "overwrite",
    }),
  });
  expect(res.status).toBe(200);
}

/** A token signed with the stack's own key, claiming whatever the test says (never reachable without the key). */
function forged(c: {
  organizationId: string;
  userId: string;
  ref: FileRef;
  version: string;
  exp?: number;
}): string {
  const t = mintPreviewToken(key, { ...c, exp: c.exp ?? Math.floor(Date.now() / 1000) + 120 });
  minted.push(t);
  return `${PREVIEW_PATH}?t=${t}`;
}

const codeOf = (res: LightMyRequestResponse): unknown => (res.json() as Json).error?.code;

/** `who` mints a preview token for `ref`; the raw answer. */
async function mint(who: TestClient, ref: Json): Promise<Res> {
  const res = (await who.request("POST", "/api/v1/files/preview-token", { ref })) as Res;
  if (res.status === 200 && typeof res.body?.url === "string") {
    const t = new URL(res.body.url as string).searchParams.get("t");
    if (t) minted.push(t);
  }
  return res;
}

/** The frame's fetch of a minted URL: no cookie unless `headers` brings one, `Sec-Fetch-Dest: iframe` by default. */
async function frame(url: string, headers: Record<string, string> = { "sec-fetch-dest": "iframe" }) {
  const u = new URL(url);
  return s.stack.built.app.inject({ method: "GET", url: u.pathname + u.search, headers });
}

const auditRows = async (resourceId: string) =>
  (
    await s.su.query(
      "select user_id, metadata from app.audit_events where action = 'file.preview_opened' and resource_id = $1 order by occurred_at, id",
      [resourceId],
    )
  ).rows as { user_id: string; metadata: Json }[];

function expectPreviewHeaders(res: LightMyRequestResponse) {
  expect(res.headers["content-security-policy"]).toBe(CSP);
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["referrer-policy"]).toBe("no-referrer");
  expect(res.headers["cache-control"]).toBe("no-store");
}

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: { ...storage.env, OCW_TRUSTED_ORIGINS: TRUSTED } });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  key = previewKey(s.stack.env.OCW_ENCRYPTION_KEY);
  const n = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  nova = n.agent.id as string;
  novaDm = n.dmId as string;
  ids.chart = await sendFile(s.sam, novaDm, "chart.html", "text/html", CHART);
  ids.big = await sendFile(s.sam, novaDm, "big.html", "text/html", BIG);
  ids.notes = await sendFile(s.sam, novaDm, "report.md", "text/markdown", NOTES);

  // Ana's DM with the admin: Sam reads nothing there.
  anaDm = (
    await ok(
      s.alex.request("POST", "/api/v1/dms", {
        participants: [{ kind: "user", id: s.victorId }],
      }) as Promise<Res>,
    )
  ).id as string;
  ids.anaPage = await sendFile(s.alex, anaDm, "ana.html", "text/html", ANA_PAGE);

  // A private channel Sam and Ana both belong to; Ana posts the mockup.
  room = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", {
        name: "design-room",
        visibility: "private",
      }) as Promise<Res>,
    )
  ).id as string;
  for (const id of [s.samId, s.alexId])
    await ok(
      s.victor.request("POST", `/api/v1/channels/${room}/members`, { kind: "user", id }) as Promise<Res>,
    );
  ids.mockup = await sendFile(s.alex, room, "mockup.html", "text/html", MOCKUP);

  await seed(nova, "site/report.html", REPORT_V1);
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("the HTML preview (07.25-27)", () => {
  it("tracer: Sam mints a token for his HTML attachment and the frame gets its bytes under the D-13 headers", async () => {
    const before = Date.now();
    const res = await mint(s.sam, { root: "attachment", attachmentId: ids.chart });
    expect(res.status).toBe(200);
    const url = new URL(res.body?.url as string);
    expect(url.origin).toBe(API_ORIGIN);
    expect(url.pathname).toBe(PREVIEW_PATH);
    expect([...url.searchParams.keys()]).toEqual(["t"]);
    expect(url.searchParams.get("t")).toMatch(/^fpv1\./u);
    const expiresAt = Date.parse(res.body?.expiresAt as string);
    expect(Math.abs(expiresAt - (before + 120_000))).toBeLessThanOrEqual(2_000);

    const page = await frame(url.href);
    expect(page.statusCode).toBe(200);
    expect(page.rawPayload.equals(CHART)).toBe(true);
    expectPreviewHeaders(page);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(page.headers["x-frame-options"]).toBeUndefined();
  });

  it("the mint answers no-store; each mint is audited with ids only and the fetch is not", async () => {
    const before = await auditRows(ids.chart);
    const res = (await s.sam.request("POST", "/api/v1/files/preview-token", {
      ref: { root: "attachment", attachmentId: ids.chart },
    })) as Res;
    expect(res.status).toBe(200);
    minted.push(new URL(res.body?.url as string).searchParams.get("t") ?? "");
    const after = await auditRows(ids.chart);
    expect(after).toHaveLength(before.length + 1);
    const row = after.at(-1);
    expect(row?.user_id).toBe(s.samId);
    expect(row?.metadata).toEqual({ root: "attachment", refId: ids.chart });

    expect((await frame(res.body?.url as string)).statusCode).toBe(200);
    expect(await auditRows(ids.chart)).toHaveLength(after.length);

    const raw = await fetch(`${s.stack.baseUrl}/api/v1/files/preview-token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: s.sam.cookieHeader,
        origin: "http://localhost:3999",
      },
      body: JSON.stringify({ ref: { root: "attachment", attachmentId: ids.chart } }),
    });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("cache-control")).toBe("no-store");
    const body = (await raw.json()) as { url: string };
    minted.push(new URL(body.url).searchParams.get("t") ?? "");
  });
});

describe("refusals and isolation (07.25-27 Task 3)", () => {
  it("frame-only: anything but Sec-Fetch-Dest iframe is 403 preview_frame_only, before the token is read", async () => {
    const url = (await ok(mint(s.sam, { root: "attachment", attachmentId: ids.chart }))).url as string;
    const cases: Record<string, string>[] = [
      {},
      { "sec-fetch-dest": "document" },
      { "sec-fetch-dest": "frame" },
      { "sec-fetch-dest": "empty" },
      { "sec-fetch-dest": "IFRAME " },
      { "sec-fetch-dest": "Iframe" },
    ];
    for (const headers of cases) {
      const res = await frame(url, headers);
      expect(res.statusCode, JSON.stringify(headers)).toBe(403);
      expect(codeOf(res)).toBe("preview_frame_only");
      expectPreviewHeaders(res);
    }
    // A garbage token without the header: the frame check runs first.
    const garbage = await s.stack.built.app.inject({ method: "GET", url: `${PREVIEW_PATH}?t=garbage` });
    expect(garbage.statusCode).toBe(403);
    expect(codeOf(garbage)).toBe("preview_frame_only");
  });

  it("token refusals at fetch: a changed character or no token is 404 preview_token_invalid; past expiry is 410", async () => {
    const url = new URL(
      (await ok(mint(s.sam, { root: "attachment", attachmentId: ids.chart }))).url as string,
    );
    const t = url.searchParams.get("t") as string;
    const at = 12;
    const changed = t.slice(0, at) + (t[at] === "A" ? "B" : "A") + t.slice(at + 1);
    for (const target of [
      `${PREVIEW_PATH}?t=${changed}`,
      PREVIEW_PATH,
      `${PREVIEW_PATH}?t=${"x".repeat(5000)}`,
    ]) {
      const res = await s.stack.built.app.inject({
        method: "GET",
        url: target,
        headers: { "sec-fetch-dest": "iframe" },
      });
      expect(res.statusCode, target.slice(0, 60)).toBe(404);
      expect(codeOf(res)).toBe("preview_token_invalid");
      expectPreviewHeaders(res);
    }
    const expired = forged({
      organizationId: s.orgA,
      userId: s.samId,
      ref: { root: "attachment", attachmentId: ids.chart },
      version: sha256(CHART),
      exp: Math.floor(Date.now() / 1000) - 1,
    });
    const res = await frame(`${API_ORIGIN}${expired}`);
    expect(res.statusCode).toBe(410);
    expect(codeOf(res)).toBe("preview_token_expired");
    expectPreviewHeaders(res);
  });

  it("cookies are ignored: Sam's cookie with Ana's token serves Ana's file; Sam's token with no cookie serves his", async () => {
    // Sam cannot read Ana's DM file himself.
    expect((await mint(s.sam, { root: "attachment", attachmentId: ids.anaPage })).status).toBe(404);
    const anaUrl = (await ok(mint(s.alex, { root: "attachment", attachmentId: ids.anaPage }))).url as string;
    const res = await frame(anaUrl, { "sec-fetch-dest": "iframe", cookie: s.sam.cookieHeader });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(ANA_PAGE)).toBe(true);

    const samUrl = (await ok(mint(s.sam, { root: "attachment", attachmentId: ids.chart }))).url as string;
    const mine = await frame(samUrl);
    expect(mine.statusCode).toBe(200);
    expect(mine.rawPayload.equals(CHART)).toBe(true);
  });

  it("re-decided as the token's user: another member (other member) and the organization-B member (cross-tenant) get 404", async () => {
    const ref: FileRef = { root: "attachment", attachmentId: ids.chart };
    const version = sha256(CHART);
    for (const [label, who] of [
      ["other member", { organizationId: s.orgA, userId: s.alexId }],
      ["cross-tenant", { organizationId: s.orgB, userId: s.eveId }],
      ["cross-tenant, claiming organization A", { organizationId: s.orgA, userId: s.eveId }],
    ] as const) {
      const res = await frame(`${API_ORIGIN}${forged({ ...who, ref, version })}`);
      expect(res.statusCode, label).toBe(404);
      expect(codeOf(res), label).toBe("file_not_found");
      expectPreviewHeaders(res);
    }
  });

  it("at mint, a file the caller cannot read is 404 file_not_found, the same body as a missing one", async () => {
    const missing = await mint(s.alex, { root: "attachment", attachmentId: randomUUID() });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: { code: "file_not_found", message: "This file isn't available anymore." },
    });
    // Ana (other member) and the organization-B member (cross-tenant) on Sam's DM file.
    for (const who of [s.alex, s.eve]) {
      const res = await mint(who, { root: "attachment", attachmentId: ids.chart });
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
  });

  it("a member who left the private channel loses the preview: 404 file_not_found", async () => {
    const url = (await ok(mint(s.sam, { root: "attachment", attachmentId: ids.mockup }))).url as string;
    expect((await frame(url)).statusCode).toBe(200);
    await ok(s.sam.request("POST", `/api/v1/channels/${room}/leave`) as Promise<Res>);
    const res = await frame(url);
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("file_not_found");
  });

  it("a sandbox file rewritten after minting is 410 preview_file_changed; its mint is audited with the bot id", async () => {
    const url = (await ok(mint(s.sam, { root: "sandbox", agentId: nova, path: "site/report.html" })))
      .url as string;
    const rows = await auditRows(nova);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toEqual({ root: "sandbox", agentId: nova });
    const first = await frame(url);
    expect(first.statusCode).toBe(200);
    expect(first.rawPayload.toString("utf8")).toBe(REPORT_V1);

    await seed(nova, "site/report.html", REPORT_V2);
    const res = await frame(url);
    expect(res.statusCode).toBe(410);
    expect(codeOf(res)).toBe("preview_file_changed");
    expectPreviewHeaders(res);
  });

  it("size and type: over 2 MiB is 413 preview_too_large (mint and fetch); a non-HTML file is 422 preview_not_html", async () => {
    const big = await mint(s.sam, { root: "attachment", attachmentId: ids.big });
    expect(big.status).toBe(413);
    expect((big.body?.error as Json | undefined)?.code).toBe("preview_too_large");
    const bigFetch = await frame(
      `${API_ORIGIN}${forged({ organizationId: s.orgA, userId: s.samId, ref: { root: "attachment", attachmentId: ids.big }, version: sha256(BIG) })}`,
    );
    expect(bigFetch.statusCode).toBe(413);
    expect(codeOf(bigFetch)).toBe("preview_too_large");

    const md = await mint(s.sam, { root: "attachment", attachmentId: ids.notes });
    expect(md.status).toBe(422);
    expect((md.body?.error as Json | undefined)?.code).toBe("preview_not_html");
    const mdFetch = await frame(
      `${API_ORIGIN}${forged({ organizationId: s.orgA, userId: s.samId, ref: { root: "attachment", attachmentId: ids.notes }, version: sha256(NOTES) })}`,
    );
    expect(mdFetch.statusCode).toBe(422);
    expect(codeOf(mdFetch)).toBe("preview_not_html");
  });

  it("a deactivated member's token stops working: 404", async () => {
    const url = (await ok(mint(s.alex, { root: "attachment", attachmentId: ids.anaPage }))).url as string;
    expect((await frame(url)).statusCode).toBe(200);
    await ok(s.victor.request("POST", `/api/v1/members/${s.alexId}/deactivate`, {}) as Promise<Res>);
    const res = await frame(url);
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("file_not_found");
  });

  it("no captured log line carries a token, t= or fpv1.", () => {
    expect(minted.length).toBeGreaterThan(10);
    const all = s.logs.join("\n");
    expect(all).toContain(PREVIEW_PATH);
    for (const t of minted) expect(all).not.toContain(t);
    expect(all).not.toContain("t=");
    expect(all).not.toContain("fpv1.");
  });
});

describe("with OCW_FILE_PREVIEW_ORIGIN (D-15, D-35)", () => {
  /** The same database, Redis, storage and keys, built with the preview origin set. */
  let withOrigin: BuiltApp;
  beforeAll(async () => {
    withOrigin = await buildApp(
      { ...s.stack.env, OCW_FILE_PREVIEW_ORIGIN: PREVIEW_ORIGIN },
      { logger: false, secretStore: createEnvFileSecretStore({ ...process.env, ...storage.env }) },
    );
    await withOrigin.app.ready();
  });
  afterAll(async () => {
    await withOrigin?.close();
  });

  const samMint = () =>
    withOrigin.app.inject({
      method: "POST",
      url: "/api/v1/files/preview-token",
      headers: {
        host: API_HOST,
        origin: WEB_ORIGIN,
        cookie: s.sam.cookieHeader,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ ref: { root: "attachment", attachmentId: ids.chart } }),
    });

  it("the minted URL is on the preview origin, which serves the preview; the app's host does not", async () => {
    const res = await samMint();
    expect(res.statusCode).toBe(200);
    const url = new URL((res.json() as { url: string }).url);
    minted.push(url.searchParams.get("t") ?? "");
    expect(url.origin).toBe(PREVIEW_ORIGIN);
    expect(url.pathname).toBe(PREVIEW_PATH);

    const page = await withOrigin.app.inject({
      method: "GET",
      url: url.pathname + url.search,
      headers: { host: PREVIEW_HOST, "sec-fetch-dest": "iframe" },
    });
    expect(page.statusCode).toBe(200);
    expect(page.rawPayload.equals(CHART)).toBe(true);
    expectPreviewHeaders(page);

    const onApp = await withOrigin.app.inject({
      method: "GET",
      url: url.pathname + url.search,
      headers: { host: API_HOST, "sec-fetch-dest": "iframe" },
    });
    expect(onApp.statusCode).toBe(404);
  });

  it("the token mint and /health are 404 on the preview host", async () => {
    const mintThere = await withOrigin.app.inject({
      method: "POST",
      url: "/api/v1/files/preview-token",
      headers: { host: PREVIEW_HOST, cookie: s.sam.cookieHeader, "content-type": "application/json" },
      payload: JSON.stringify({ ref: { root: "attachment", attachmentId: ids.chart } }),
    });
    expect(mintThere.statusCode).toBe(404);
    const health = await withOrigin.app.inject({
      method: "GET",
      url: "/health",
      headers: { host: PREVIEW_HOST },
    });
    expect(health.statusCode).toBe(404);
  });
});
