import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeWeb, startFakeWeb, webTestEnv } from "../testing";
import { extractPage } from "./extract";
import { fetchPage, READER_ACCEPT } from "./fetch";

describe("bounded page fetch", () => {
  let fake: FakeWeb;
  beforeAll(async () => {
    fake = await startFakeWeb();
  });
  afterAll(async () => {
    await fake.close();
  });
  it.each([
    ["redirect-private", "private_address"],
    ["redirect-6", "too_many_redirects"],
    ["huge-6mib.html", "too_large"],
    ["paper-21mib.pdf", "too_large"],
    ["gzip-bomb", "too_large"],
    ["blocked-403", "blocked"],
    ["challenge.html", "blocked"],
  ] as const)("refuses %s as %s", async (name, code) => {
    expect(await fetchPage({ env: webTestEnv(fake) }, fake.page(name))).toMatchObject({ ok: false, code });
  });
  it("resolves five relative redirects and honors Markdown and PDF responses", async () => {
    const core = { env: webTestEnv(fake) };
    const result = await fetchPage(core, fake.page("redirect-5"));
    expect(result).toMatchObject({ ok: true, finalUrl: fake.page("clara-campoamor.html") });
    for (const [name, extractor] of [
      ["doc.md", "markdown"],
      ["paper.pdf", "pdf"],
    ] as const) {
      const raw = await fetchPage(core, fake.page(name));
      if (!raw.ok) throw new Error(raw.code);
      expect(await extractPage(raw.bytes, raw.contentType, raw.finalUrl)).toMatchObject({
        ok: true,
        extractor,
      });
    }
  });
  it("checks the target at each hop and does not fetch the disallowed page", async () => {
    const checked: string[] = [];
    const result = await fetchPage({ env: webTestEnv(fake) }, fake.page("redirect-1"), {
      allowed: async (url) => {
        checked.push(url);
        return checked.length === 1;
      },
    });
    expect(result).toMatchObject({ ok: false, code: "disallowed_by_robots" });
    expect(checked).toEqual([fake.page("redirect-1"), fake.page("clara-campoamor.html")]);
  });
  it("attempts HTTPS and never retries over plain HTTP outside the explicit test allowlist", async () => {
    const env = webTestEnv(fake);
    env.OCW_WEB_TEST_HTTP_HOSTS.clear();
    const before = fake.requests.length;
    expect(await fetchPage({ env }, fake.page("insecure-only"))).toMatchObject({
      ok: false,
      code: "insecure_http",
    });
    expect(fake.requests).toHaveLength(before);
  });
  it("sets the media preference and never forwards credentials, even after a redirect; a stalled hop times out", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      calls.push(req.headers);
      if (req.url === "/slow") return;
      if (req.url === "/first") {
        res.writeHead(302, { "set-cookie": "secret=1", location: "/last" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("# Document");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const core = { env: webTestEnv(fake) };
      expect(await fetchPage(core, `${origin}/first`)).toMatchObject({ ok: true });
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.accept).toBe(READER_ACCEPT);
        expect(call.cookie).toBeUndefined();
        expect(call.authorization).toBeUndefined();
      }
      expect(await fetchPage(core, `${origin}/slow`, { timeoutMs: 125 })).toMatchObject({
        ok: false,
        code: "timeout",
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
