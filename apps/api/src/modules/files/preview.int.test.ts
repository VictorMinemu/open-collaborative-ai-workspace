import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PREVIEW_PATH } from "../../lib/preview-host";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";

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

let storage: TestStorage;
let s: SandboxStack;
let novaDm: string;
const ids = {} as { chart: string };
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
  const n = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  novaDm = n.dmId as string;
  ids.chart = await sendFile(s.sam, novaDm, "chart.html", "text/html", CHART);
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
