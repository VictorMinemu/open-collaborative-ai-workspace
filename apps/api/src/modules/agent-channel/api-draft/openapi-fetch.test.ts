import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { API_DRAFT_LIMITS } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { loadEnv } from "../../../config/env";
import { fetchOpenApiDocument, referredFiles, withDocumentRoom } from "./openapi-fetch";

let server: Server;
let base: (host: string) => string;
let seen: { url: string; headers: string[] }[] = [];
let open = 0;
let most = 0;
const env = loadEnv({
  DATABASE_URL: "postgres://app:x@db.internal:6543/ocw",
  AUTH_DATABASE_URL: "postgres://auth:x@db.internal:6543/ocw",
  REDIS_URL: "redis://cache.internal:6380",
  BETTER_AUTH_SECRET: "b".repeat(32),
  OCW_SETUP_TOKEN: "s".repeat(16),
  OCW_ENCRYPTION_KEY: "a".repeat(64),
  OCW_PUBLIC_API_URL: "https://ocw.example.com",
  NODE_ENV: "test",
  OCW_EGRESS_TEST_HOSTS: "one=127.0.0.1,two=127.0.0.1,three=127.0.0.1,four=127.0.0.1",
});

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: `${req.headers.host?.split(":")[0]}${req.url}`, headers: Object.keys(req.headers) });
    most = Math.max(most, ++open);
    const end = (status: number, body: string, headers = {}) =>
      setTimeout(() => {
        open--;
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(body);
      }, 10);
    if (req.url === "/busy" && seen.filter((r) => r.url === "one/busy").length === 1) return end(503, "{}");
    if (req.url === "/stalls") return void open--;
    if (req.url === "/moved") return end(302, "", { location: "/a" });
    if (req.url === "/gone") return end(404, "{}");
    if (req.url === "/image") return end(200, "{}", { "content-type": "image/png" });
    if (req.url === "/huge") return end(200, " ".repeat(API_DRAFT_LIMITS.fileBytes + 1));
    if (req.url?.startsWith("/big")) return end(200, " ".repeat(API_DRAFT_LIMITS.fileBytes - 1));
    return end(200, `{"at":"${req.url}"}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = (host) => `http://${host}:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  seen = [];
  most = 0;
});
afterAll(() => server.close());

it("fetches each file with the checks of the document, without a key, and leaves out what fails", async () => {
  const more = referredFiles({ env }, `${base("one")}/root`, 100);
  const urls = ["/a", "/moved", "/gone", "/image", "/huge"].map((path) => base("one") + path);
  const refused = ["https://localhost/x", "https://10.0.0.1/x", "https://metadata.google.internal/x"];
  const got = await more([...urls, ...refused]);
  expect([...got.keys()]).toEqual([`${base("one")}/a`]);
  expect(Buffer.from(got.get(`${base("one")}/a`) ?? []).toString()).toBe('{"at":"/a"}');
  // The redirect was not followed, nothing refused was called, and only what may pass is asked again.
  expect(seen.map((r) => r.url).sort()).toEqual([
    "one/a",
    "one/gone",
    "one/gone",
    "one/huge",
    "one/image",
    "one/moved",
  ]);
  for (const { headers } of seen) expect(headers).not.toEqual(expect.arrayContaining(["authorization"]));
  // In production a plain http file is not fetched at all.
  const strict = { env: { ...env, NODE_ENV: "production" as const, OCW_EGRESS_TEST_HOSTS: new Map() } };
  expect(await fetchOpenApiDocument(strict, "http://docs.example/a.json")).toMatchObject({
    code: "spec_unreachable",
  });
  const strictly = referredFiles(strict, "https://docs.example/a.json", 0);
  expect((await strictly([`${base("one")}/a`, "http://docs.example/b.json"])).size).toBe(0);
  expect(seen).toHaveLength(6);
});

it("asks a busy server once more, and one that stalls does not take the time of the others", async () => {
  const more = referredFiles({ env }, `${base("one")}/root`, 0);
  const started = Date.now();
  const got = await more(["/busy", "/stalls", "/a", "/b"].map((path) => base("one") + path));
  expect([...got.keys()].map((url) => new URL(url).pathname).sort()).toEqual(["/a", "/b", "/busy"]);
  expect(Date.now() - started).toBeLessThan(API_DRAFT_LIMITS.filesMs / 2);
}, 15_000);

it("shares one allowance of hosts, bytes and simultaneous calls over every round", async () => {
  const more = referredFiles({ env }, `${base("one")}/root`, 0);
  expect((await more([`${base("two")}/a`, `${base("three")}/a`])).size).toBe(2);
  expect((await more([`${base("four")}/a`, `${base("two")}/b`])).size).toBe(1);
  expect(seen.map((r) => r.url)).not.toContain("four/a");

  const fits = Math.floor(API_DRAFT_LIMITS.specBytes / (API_DRAFT_LIMITS.fileBytes - 1));
  const big = Array.from({ length: fits + 6 }, (_, i) => `${base("one")}/big${i}`);
  const all = referredFiles({ env }, `${base("one")}/root`, 0);
  const first = await all(big.slice(0, 2));
  const rest = await all(big.slice(2));
  const bytes = [...first.values(), ...rest.values()].reduce((sum, b) => sum + b.byteLength, 0);
  expect(bytes).toBeLessThanOrEqual(API_DRAFT_LIMITS.specBytes);
  expect(first.size + rest.size).toBe(fits);
  expect(most).toBeLessThanOrEqual(API_DRAFT_LIMITS.filesAtOnce);
});

it("keeps only a few documents in memory at once, and frees the place after an error", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = Array.from({ length: API_DRAFT_LIMITS.documentsAtOnce }, (_, i) =>
    withDocumentRoom("person " + i, async () => {
      await held;
      throw Error("x");
    }).catch(() => "failed"),
  );
  expect(await withDocumentRoom("other", async () => "read")).toMatchObject({ code: "parser_busy" });
  release();
  expect(await Promise.all(running)).toEqual(running.map(() => "failed"));
  expect(await withDocumentRoom("other", async () => "read")).toBe("read");
});

it("gives one person one place, so nobody takes the reader from everybody else", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = withDocumentRoom("ana", () => held);
  expect(await withDocumentRoom("ana", async () => "read")).toMatchObject({ code: "parser_busy" });
  expect(await withDocumentRoom("bea", async () => "read")).toBe("read");
  release();
  await first;
  expect(await withDocumentRoom("ana", async () => "read")).toBe("read");
});
