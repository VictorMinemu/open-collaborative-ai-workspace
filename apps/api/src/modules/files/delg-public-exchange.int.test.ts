import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import {
  enableLinks,
  exchange,
  issueLink,
  publicFixture,
  publicList,
  publicSite,
} from "../../testing-public-files";
import { makeNote } from "../../testing-sharing";

const get = publicFixture();
it("serves a fixed data-free shell, strips the fragment before the first deliberate exchange, and gives one neutral failure", async () => {
  const f = get(),
    { revision } = await enableLinks(f);
  const note = await makeNote(f.sam, "Ordinary.txt", "Matters/", "Simple current file.");
  const active = await issueLink(f, note, revision);
  const host = new URL(publicSite).host;
  const shell = await f.stack.built.app.inject({ url: "/shared-file", headers: { host } });
  expect(shell.statusCode).toBe(200);
  expect(shell.headers["content-type"]).toContain("text/html");
  expect(shell.body).toContain("View shared files");
  const script = shell.body.match(/<script>([\s\S]+?)<\/script>/u)?.[1] ?? "";
  expect(script.indexOf("replaceState")).toBeGreaterThan(0);
  expect(script.indexOf("replaceState")).toBeLessThan(script.indexOf("fetch("));
  expect(script).not.toMatch(/innerHTML|localStorage|sessionStorage|sendBeacon|\.cookie|serviceWorker/u);
  expect(shell.headers["content-security-policy"]).toContain(
    `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`,
  );
  expect(shell.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  for (const text of [note.name, note.id, f.samId, f.orgA, active.token, active.link.linkId])
    expect(shell.body.includes(text)).toBe(false);
  const valid = { action: "list", token: active.token };
  expect((await publicList(f, active.token)).items).toMatchObject([{ name: note.name, bytes: note.size }]);
  const response = await exchange(f, valid);
  for (const value of [note.id, note.folder, f.samId, f.orgA, active.token, active.link.linkId])
    expect(response.body.includes(value)).toBe(false);
  const bad = await exchange(f, { action: "list", token: "invalid" });
  expect(bad.statusCode).toBe(404);
  const invalidHeaders: Record<string, string>[] = [
    { cookie: "session=irrelevant" },
    { authorization: "Bearer ignored" },
    { "sec-fetch-site": "cross-site" },
    { origin: WEB_ORIGIN },
    { origin: "null" },
    { "content-type": "text/plain" },
    { host: "localhost:4999" },
    { range: "bytes=0-10" },
  ];
  for (const headers of invalidHeaders) {
    const res = await exchange(f, valid, headers);
    expect([res.statusCode, res.body]).toEqual([bad.statusCode, bad.body]);
  }
  for (const form of [
    { ...valid, email: "extra" },
    { ...valid, organizationId: f.orgA },
    { ...valid, padding: "a".repeat(4096) },
    { ...valid, itemId: note.id },
    { ...valid, token: `pf1.${"A".repeat(43)}` },
  ]) {
    const res = await exchange(f, form);
    expect([res.statusCode, res.body]).toEqual([bad.statusCode, bad.body]);
  }
  for (const output of [bad, response, shell]) {
    expect(output.headers["referrer-policy"]).toBe("no-referrer");
    expect(output.headers["x-content-type-options"]).toBe("nosniff");
    expect(output.headers["x-robots-tag"]).toContain("noindex");
    expect(output.headers["cache-control"]).toContain("no-store");
    expect(output.headers["set-cookie"]).toBeUndefined();
    expect(output.headers["access-control-allow-origin"]).toBeUndefined();
  }
  expect(f.logs.some((line) => line.includes(active.token) || line.includes("Simple current file."))).toBe(
    false,
  );
}, 120000);
