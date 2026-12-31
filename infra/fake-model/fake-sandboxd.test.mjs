// node --test infra/fake-model/fake-sandboxd.test.mjs
// The in-memory sandboxd (07.8-05): the bearer token, the tiny exec interpreter over a per-bot workspace, bot
// isolation, the organization kill, the down switch and the call counters (never bodies). The API's integration tests
// run against this fake; the real broker is proven by the sandbox smokes (P-13).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeSandboxd } from "./fake-sandboxd.mjs";

const TOKEN = "fake-sandboxd-token-0123456789abcdef0123";
const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const A = { orgId: ORG, agentId: randomUUID() };
const B = { orgId: ORG, agentId: randomUUID() };
const C = { orgId: OTHER_ORG, agentId: randomUUID() };

let fake;
let server;
let base;

before(async () => {
  fake = createFakeSandboxd({ token: TOKEN });
  server = createServer((req, res) => fake.handle(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
const policy = (orgId, killed = false, version = 1) => ({
  orgId,
  sandboxEgress: "off",
  browserEgress: "off",
  allowHosts: [],
  privateHosts: [],
  limits: {
    nanoCpus: 1e9,
    memoryBytes: 1073741824,
    pids: 256,
    diskQuotaBytes: 2147483648,
    idleStopMs: 900000,
  },
  browserLimits: {
    nanoCpus: 1e9,
    memoryBytes: 2147483648,
    pids: 512,
    diskQuotaBytes: 2147483648,
    idleStopMs: 300000,
  },
  killed,
  version,
});

beforeEach(async () => {
  assert.equal((await fetch(`${base}/__control/reset`, { method: "POST" })).status, 200);
  // Like sandboxd, the fake has no default policy: the API pushes one before anything runs.
  for (const orgId of [ORG, OTHER_ORG]) assert.equal((await op("/v1/policy", policy(orgId))).status, 200);
});

async function op(path, body, token = TOKEN, method = "POST") {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const ensure = (target) => op("/v1/sandboxes/ensure", { target });
const exec = (target, argv, extra = {}) =>
  op("/v1/sandboxes/exec", { target, argv, cwd: "", timeoutMs: 60_000, yieldMs: 25_000, ...extra });
const stats = async () => (await fetch(`${base}/__control/stats`)).json();

describe("fake sandboxd", () => {
  it("refuses every op without the bearer token (401, no body echo)", async () => {
    const none = await op("/v1/sandboxes/exec", { target: A, argv: ["echo", "secret-argv"] }, null);
    assert.equal(none.status, 401);
    assert.equal(none.body.error.code, "unauthorized");
    assert.ok(!JSON.stringify(none.body).includes("secret-argv"));
    assert.equal((await op("/v1/info", undefined, "wrong-token", "GET")).status, 401);
  });

  it("info answers the contract shape", async () => {
    const r = await op("/v1/info", undefined, TOKEN, "GET");
    assert.equal(r.status, 200);
    assert.equal(r.body.dockerOk, true);
    assert.equal(r.body.runtime, "gvisor");
    assert.equal(typeof r.body.namespace, "string");
  });

  it("ensure, then a shell writes and reads a file in bot A's workspace", async () => {
    const e = await ensure(A);
    assert.equal(e.status, 200);
    assert.equal(e.body.state, "running");
    assert.deepEqual(e.body.target, A);
    const r = await exec(A, ["sh", "-c", "echo hi > note.txt && cat note.txt"]);
    assert.equal(r.status, 200);
    assert.deepEqual(
      { status: r.body.status, exitCode: r.body.exitCode, stdout: r.body.stdout, stderr: r.body.stderr },
      { status: "exited", exitCode: 0, stdout: "hi\n", stderr: "" },
    );
    assert.equal(r.body.truncated, false);
    assert.equal(typeof r.body.durationMs, "number");
  });

  it("bot B never sees bot A's file", async () => {
    await ensure(A);
    await exec(A, ["sh", "-c", "echo hi > note.txt"]);
    await ensure(B);
    const r = await exec(B, ["cat", "note.txt"]);
    assert.equal(r.status, 200);
    assert.equal(r.body.exitCode, 1);
    assert.match(r.body.stderr, /No such file/);
  });

  it("interprets id -u, env (no OCW_ variable), ls, append, exit N and an unknown program", async () => {
    await ensure(A);
    assert.equal((await exec(A, ["id", "-u"])).body.stdout, "10001\n");
    const env = (await exec(A, ["env"])).body.stdout;
    assert.match(env, /HOME=\/workspace/);
    assert.ok(!env.includes("OCW_"));
    await exec(A, ["sh", "-c", "echo a > f.txt; echo b >> f.txt"]);
    assert.equal((await exec(A, ["cat", "f.txt"])).body.stdout, "a\nb\n");
    assert.equal((await exec(A, ["ls"])).body.stdout, "f.txt\n");
    assert.equal((await exec(A, ["sh", "-c", "exit 3"])).body.exitCode, 3);
    const missing = await exec(A, ["nope"]);
    assert.equal(missing.body.exitCode, 127);
    // `&&` stops at the first failure.
    assert.equal((await exec(A, ["sh", "-c", "cat gone.txt && echo never"])).body.stdout, "");
  });

  it("a sleep longer than the yield returns a process id that a later poll finishes", async () => {
    await ensure(A);
    const r = await exec(A, ["sleep", "1"], { yieldMs: 0 });
    assert.equal(r.body.status, "running");
    assert.match(r.body.processId, /^[A-Za-z0-9_-]{1,64}$/);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const polled = await op("/v1/sandboxes/process", {
      target: A,
      processId: r.body.processId,
      action: "poll",
    });
    assert.equal(polled.body.status, "exited");
    assert.equal(polled.body.exitCode, 0);
  });

  it("killOrg stops every sandbox of that organization only; exec then answers 409 killed until ensure", async () => {
    await ensure(A);
    await ensure(B);
    await ensure(C);
    const killed = await op("/v1/orgs/kill", { orgId: ORG });
    assert.equal(killed.status, 200);
    assert.equal(killed.body.removed, 2);
    const r = await exec(A, ["echo", "hi"]);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "killed");
    assert.equal((await exec(C, ["echo", "still"])).body.stdout, "still\n");
    await ensure(A);
    assert.equal((await exec(A, ["echo", "back"])).body.stdout, "back\n");
  });

  it("exec before any ensure answers 404 not_found", async () => {
    const r = await exec(A, ["echo", "hi"]);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "not_found");
  });

  it("down: every op answers 503 docker_unavailable until up", async () => {
    await fetch(`${base}/__control/down`, { method: "POST" });
    assert.equal((await ensure(A)).status, 503);
    const info = await op("/v1/info", undefined, TOKEN, "GET");
    assert.equal(info.status, 503);
    assert.equal(info.body.error.code, "docker_unavailable");
    await fetch(`${base}/__control/up`, { method: "POST" });
    assert.equal((await ensure(A)).status, 200);
  });

  it("an unknown op is 404; a body failing the shape is 400", async () => {
    assert.equal((await op("/v1/nothing", {})).status, 404);
    const bad = await op("/v1/sandboxes/exec", { target: A, argv: "echo hi" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "invalid_request");
  });

  it("no policy → ensure, exec and writes answer 409 policy_missing; killed → killed; a stale push is ignored", async () => {
    await ensure(A);
    assert.equal((await fetch(`${base}/__control/reboot`, { method: "POST" })).status, 200);
    for (const r of [
      await ensure(A),
      await exec(A, ["echo", "hi"]),
      await op("/v1/files/write", {
        target: A,
        path: "a.txt",
        content: "x",
        encoding: "utf8",
        mode: "create",
      }),
    ]) {
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "policy_missing");
    }
    assert.equal((await op("/v1/files/list", { target: A, path: "" })).status, 200);
    assert.equal((await op("/v1/policy", policy(ORG, true, 2))).status, 200);
    assert.equal((await op("/v1/policy", policy(ORG, false, 1))).status, 200);
    assert.deepEqual(fake.policyOf(ORG), { killed: true });
    const refused = await ensure(A);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "killed");
    assert.equal((await op("/v1/policy", policy(ORG, false, 3))).status, 200);
    assert.equal((await ensure(A)).status, 200);
  });

  it("reboot: a new boot id and an empty feed; the sandboxes stay", async () => {
    await ensure(A);
    const first = (await op("/v1/events?after=0&waitMs=0", undefined, TOKEN, "GET")).body;
    assert.ok(first.events.length > 0);
    await fetch(`${base}/__control/reboot`, { method: "POST" });
    const next = (await op("/v1/events?after=0&waitMs=0", undefined, TOKEN, "GET")).body;
    assert.notEqual(next.bootId, first.bootId);
    assert.equal(next.events.length, 0);
    assert.equal(fake.stateOf(A), "running");
    assert.equal(fake.policyOf(ORG), null);
  });

  it("holds only the selected bot's next tool response until released, with the real result", async () => {
    const change = (action, operation = "exec", target = A) =>
      op("/__control/activity", { target, operation, action });
    await ensure(A);
    await ensure(B);
    assert.equal((await change("arm", "ensure")).status, 400);
    assert.equal((await change("arm")).status, 200);
    assert.equal((await change("arm")).status, 409);
    let answered = false;
    const response = exec(A, ["echo", "ready"]).then((result) => {
      answered = true;
      return result;
    });
    try {
      for (let i = 0; i < 100; i++) {
        if ((await change("status")).body.held) break;
      }
      assert.equal((await change("status")).body.held, true);
      assert.equal((await change("release", "exec", B)).status, 409);
      assert.equal((await exec(B, ["echo", "other"])).status, 200);
      assert.equal((await exec(A, ["echo", "later"])).status, 200);
      assert.equal(answered, false);
    } finally {
      assert.equal((await change("release")).body.held, true);
    }
    assert.equal((await response).status, 200);
    assert.equal((await response).body.stdout.trim(), "ready");
    assert.equal((await change("release")).status, 409);
    assert.equal((await change("arm", "filesWrite")).status, 200);
    await op("/__control/reset", {});
    assert.equal((await change("release", "filesWrite")).status, 409);
  });

  it("stats count calls per op and per organization, never bodies", async () => {
    await ensure(A);
    await exec(A, ["echo", "OCW-SENTINEL-FAKE-1234"]);
    const s = await stats();
    assert.equal(s.calls.ensure, 1);
    assert.equal(s.calls.exec, 1);
    assert.equal(s.orgs[ORG].exec, 1);
    assert.ok(!JSON.stringify(s).includes("OCW-SENTINEL-FAKE-1234"));
  });

  it("turn snapshots keep one earlier copy per bot, support ranges and refuse a stale restore", async () => {
    const path = "note.md";
    const turnId = randomUUID();
    const write = (content, id) =>
      op("/v1/files/write", { target: A, path, content, encoding: "utf8", mode: "overwrite", turnId: id });
    await write("first");
    await write("second", turnId);
    await write("third", turnId);
    const snap = (operation, body = {}) => op("/v1/snap/" + operation, { target: A, turnId, ...body });
    const changes = (await snap("changes")).body.changes;
    assert.equal(changes[0].kind, "modified");
    assert.equal((await snap("turns", { path })).body.turns.length, 1);
    assert.equal((await snap("turns", { target: C })).body.turns.length, 0);
    assert.equal((await snap("read", { path })).body.data, Buffer.from("first").toString("base64"));
    const chunk = await op("/v1/files/chunk", { target: A, path, offset: 1, length: 2 });
    assert.deepEqual(chunk.body, { size: 5, data: Buffer.from("hi").toString("base64") });
    const restore = () => snap("restore", { paths: [path], ifSha: { [path]: changes[0].sha256 } });
    assert.equal((await restore()).body.restored, 1);
    assert.equal((await restore()).status, 409);
  });
  it("conversion fakes return a valid document and share the service refusal codes", async () => {
    const convert = () => op("/v1/convert", { format: "pdf", ext: "docx", bytes: "YWJj" });
    const pdf = Buffer.from((await convert()).body.bytes, "base64").toString("latin1");
    assert.match(pdf, /xref/);
    for (const code of ["busy", "timeout", "unavailable"]) {
      await op("/__control/convert", { code });
      if (code === "unavailable") assert.equal((await convert()).status, 503);
      else assert.deepEqual((await convert()).body, { ok: false, code });
    }
  });
  it("files: write, list, read, delete over the same workspace the shell sees", async () => {
    await ensure(A);
    const w = await op("/v1/files/write", {
      target: A,
      path: "docs/a.txt",
      content: "hello",
      encoding: "utf8",
      mode: "create",
    });
    assert.deepEqual(w.body, { path: "docs/a.txt", size: 5 });
    assert.equal((await exec(A, ["cat", "docs/a.txt"])).body.stdout, "hello");
    const list = await op("/v1/files/list", { target: A, path: "" });
    assert.deepEqual(
      list.body.entries.map((e) => [e.name, e.kind]),
      [["docs", "dir"]],
    );
    const read = await op("/v1/files/read", { target: A, path: "docs/a.txt" });
    assert.equal(read.body.content, "hello");
    const del = await op("/v1/files/delete", { target: A, path: "docs", recursive: true });
    assert.equal(del.body.deleted, 2);
  });

  describe("files: hash, move and the conditional write (07.25-04, D-09, D-27, D-31, D-38)", () => {
    const sha = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const put = (target, path, content, mode = "overwrite") =>
      op("/v1/files/write", { target, path, content, encoding: "utf8", mode });
    const read = async (target, path) => (await op("/v1/files/read", { target, path })).body?.content;

    it("filesSha hashes the stored bytes; a folder is invalid_path, a missing file 404", async () => {
      await ensure(A);
      await put(A, "docs/a.txt", "héllo");
      const r = await op("/v1/files/sha", { target: A, path: "docs/a.txt" });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { sha256: sha("héllo") });
      const dir = await op("/v1/files/sha", { target: A, path: "docs" });
      assert.equal(dir.status, 422);
      assert.equal(dir.body.error.code, "invalid_path");
      const missing = await op("/v1/files/sha", { target: A, path: "docs/b.txt" });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "not_found");
    });

    it("filesWrite with a stale ifSha answers 409 version_conflict and keeps the content; a fresh one writes", async () => {
      await ensure(A);
      await put(A, "a.md", "old");
      const stale = await op("/v1/files/write", {
        target: A,
        path: "a.md",
        content: "mine",
        encoding: "utf8",
        mode: "overwrite",
        ifSha: sha("other"),
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, "version_conflict");
      assert.equal(await read(A, "a.md"), "old");
      const fresh = await op("/v1/files/write", {
        target: A,
        path: "a.md",
        content: "bmV3",
        encoding: "base64",
        mode: "overwrite",
        ifSha: sha("old"),
      });
      assert.equal(fresh.status, 200);
      assert.deepEqual(fresh.body, { path: "a.md", size: 3 });
      assert.equal(await read(A, "a.md"), "new");
      const gone = await op("/v1/files/write", {
        target: A,
        path: "gone.md",
        content: "x",
        encoding: "utf8",
        mode: "overwrite",
        ifSha: sha("x"),
      });
      assert.equal(gone.status, 404);
      assert.equal((await op("/v1/files/stat", { target: A, path: "gone.md" })).status, 404);
    });

    it("filesMove renames a file and a folder's content, refuses an existing target with 409 target_exists and a missing source with 404", async () => {
      await ensure(A);
      await put(A, "a.txt", "a");
      await put(A, "docs/sub/b.txt", "b");
      await put(A, "keep.txt", "k");
      const file = await op("/v1/files/move", { target: A, from: "a.txt", to: "docs/a2.txt" });
      assert.equal(file.status, 200);
      assert.deepEqual(file.body, { path: "docs/a2.txt" });
      assert.equal(await read(A, "docs/a2.txt"), "a");
      assert.equal((await op("/v1/files/stat", { target: A, path: "a.txt" })).status, 404);
      const folder = await op("/v1/files/move", { target: A, from: "docs", to: "archive" });
      assert.deepEqual(folder.body, { path: "archive" });
      assert.equal(await read(A, "archive/sub/b.txt"), "b");
      assert.equal(await read(A, "archive/a2.txt"), "a");
      const root = await op("/v1/files/list", { target: A, path: "" });
      assert.deepEqual(
        root.body.entries.map((e) => [e.name, e.kind]),
        [
          ["archive", "dir"],
          ["keep.txt", "file"],
        ],
      );
      const clash = await op("/v1/files/move", { target: A, from: "keep.txt", to: "archive" });
      assert.equal(clash.status, 409);
      assert.equal(clash.body.error.code, "target_exists");
      const clashFile = await op("/v1/files/move", { target: A, from: "archive/a2.txt", to: "keep.txt" });
      assert.equal(clashFile.body.error.code, "target_exists");
      assert.equal(await read(A, "keep.txt"), "k");
      assert.equal(await read(A, "archive/a2.txt"), "a");
      const missing = await op("/v1/files/move", { target: A, from: "nope.txt", to: "x.txt" });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "not_found");
      const inside = await op("/v1/files/move", { target: A, from: "archive", to: "archive/sub/x" });
      assert.equal(inside.status, 422);
      assert.equal(inside.body.error.code, "invalid_path");
      const noParent = await op("/v1/files/move", { target: A, from: "keep.txt", to: "nowhere/keep.txt" });
      assert.equal(noParent.status, 404);
      const outside = await op("/v1/files/move", { target: A, from: "keep.txt", to: "../keep.txt" });
      assert.equal(outside.status, 422);
    });

    it("the old-helper control makes the new ops answer 503 update_pending and reset clears it", async () => {
      await ensure(A);
      await put(A, "a.txt", "a");
      const set = await fetch(`${base}/__control/files/old-helper`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ old: true }),
      });
      assert.equal(set.status, 200);
      for (const [path, body] of [
        ["/v1/files/sha", { target: A, path: "a.txt" }],
        ["/v1/files/move", { target: A, from: "a.txt", to: "b.txt" }],
        [
          "/v1/files/write",
          { target: A, path: "a.txt", content: "x", encoding: "utf8", mode: "overwrite", ifSha: sha("a") },
        ],
      ]) {
        const r = await op(path, body);
        assert.equal(r.status, 503, path);
        assert.equal(r.body.error.code, "update_pending", path);
      }
      // An unconditional write and a read keep working on the old helper.
      assert.equal((await put(A, "a.txt", "plain")).status, 200);
      assert.equal(await read(A, "a.txt"), "plain");
      assert.equal((await fetch(`${base}/__control/reset`, { method: "POST" })).status, 200);
      assert.equal((await op("/v1/policy", policy(ORG))).status, 200);
      await put(A, "a.txt", "a");
      assert.equal((await op("/v1/files/sha", { target: A, path: "a.txt" })).status, 200);
    });

    it("the new ops work on a stopped sandbox", async () => {
      await ensure(A);
      await put(A, "a.txt", "a");
      assert.equal((await op("/v1/sandboxes/stop", { target: A, reason: "idle" })).status, 200);
      assert.deepEqual((await op("/v1/files/sha", { target: A, path: "a.txt" })).body, { sha256: sha("a") });
      const w = await op("/v1/files/write", {
        target: A,
        path: "a.txt",
        content: "b",
        encoding: "utf8",
        mode: "overwrite",
        ifSha: sha("a"),
      });
      assert.equal(w.status, 200);
      assert.deepEqual((await op("/v1/files/move", { target: A, from: "a.txt", to: "c.txt" })).body, {
        path: "c.txt",
      });
      assert.equal(await read(A, "c.txt"), "b");
      const s = await stats();
      assert.equal(s.calls.ensure, 1);
    });
  });

  describe("files: bytes, not strings (07.25-19)", () => {
    // A PNG signature and IHDR start, then bytes that are not UTF-8 (0xff, a lone continuation byte, a NUL).
    const PNG = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xff,
      0x80, 0xc3,
    ]);
    const PDF = Buffer.concat([
      Buffer.from("%PDF-1.7\n%"),
      Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]),
      Buffer.from("\n%%EOF\n"),
    ]);
    const b64 = (bytes) => bytes.toString("base64");
    const download = async (target, path) => (await op("/v1/files/download", { target, path })).body;

    it("binary files survive write, upload, import, read, list, stat, append and sha", async () => {
      await ensure(A);
      const w = await op("/v1/files/write", {
        target: A,
        path: "img/a.png",
        content: b64(PNG),
        encoding: "base64",
        mode: "overwrite",
      });
      assert.deepEqual(w.body, { path: "img/a.png", size: PNG.length });
      const png = await download(A, "img/a.png");
      assert.equal(png.data, b64(PNG));
      assert.equal(png.size, PNG.length);
      for (const route of ["/v1/files/upload", "/v1/files/import"]) {
        const path = `docs/${route.endsWith("upload") ? "up" : "in"}.pdf`;
        const r = await op(route, { target: A, path, data: b64(PDF) });
        assert.deepEqual(r.body, { path, size: PDF.length }, route);
        const d = await download(A, path);
        assert.equal(d.data, b64(PDF), route);
        assert.equal(d.size, PDF.length, route);
      }
      const stat = await op("/v1/files/stat", { target: A, path: "img/a.png" });
      assert.equal(stat.body.size, PNG.length);
      const list = await op("/v1/files/list", { target: A, path: "docs" });
      assert.deepEqual(
        list.body.entries.map((e) => [e.name, e.size]),
        [
          ["in.pdf", PDF.length],
          ["up.pdf", PDF.length],
        ],
      );
      const readPng = await op("/v1/files/read", { target: A, path: "img/a.png" });
      assert.equal(readPng.body.encoding, "base64");
      assert.equal(readPng.body.content, b64(PNG));
      assert.equal(readPng.body.size, PNG.length);
      const text = "héllo ✓";
      await op("/v1/files/write", {
        target: A,
        path: "t.txt",
        content: text,
        encoding: "utf8",
        mode: "overwrite",
      });
      const readText = await op("/v1/files/read", { target: A, path: "t.txt" });
      assert.equal(readText.body.encoding, "utf8");
      assert.equal(readText.body.content, text);
      assert.equal(readText.body.size, Buffer.byteLength(text, "utf8"));
      const head = PNG.subarray(0, 8);
      const rest = PNG.subarray(8);
      await op("/v1/files/write", {
        target: A,
        path: "b.bin",
        content: b64(head),
        encoding: "base64",
        mode: "overwrite",
      });
      const appended = await op("/v1/files/write", {
        target: A,
        path: "b.bin",
        content: b64(rest),
        encoding: "base64",
        mode: "append",
      });
      assert.deepEqual(appended.body, { path: "b.bin", size: PNG.length });
      assert.equal((await download(A, "b.bin")).data, b64(PNG));
      const sha = await op("/v1/files/sha", { target: A, path: "img/a.png" });
      assert.equal(sha.body.sha256, createHash("sha256").update(PNG).digest("hex"));
      const status = await ensure(A);
      assert.equal(status.body.diskBytes, PNG.length * 2 + PDF.length * 2 + Buffer.byteLength(text, "utf8"));
    });

    it("a conditional write over a binary file checks its bytes' hash", async () => {
      await ensure(A);
      await op("/v1/files/write", {
        target: A,
        path: "a.png",
        content: b64(PNG),
        encoding: "base64",
        mode: "overwrite",
      });
      const fresh = await op("/v1/files/write", {
        target: A,
        path: "a.png",
        content: b64(PDF),
        encoding: "base64",
        mode: "overwrite",
        ifSha: createHash("sha256").update(PNG).digest("hex"),
      });
      assert.equal(fresh.status, 200);
      assert.equal((await download(A, "a.png")).data, b64(PDF));
    });

    it("the shell's cat reads the stored bytes as text", async () => {
      await ensure(A);
      await op("/v1/files/write", {
        target: A,
        path: "n.txt",
        content: b64(Buffer.from("ñ\n")),
        encoding: "base64",
        mode: "overwrite",
      });
      assert.equal((await exec(A, ["cat", "n.txt"])).body.stdout, "ñ\n");
      await exec(A, ["sh", "-c", "echo more >> n.txt"]);
      assert.equal((await download(A, "n.txt")).data, b64(Buffer.from("ñ\nmore\n")));
    });
  });

  describe("the seed control (07.25-19)", () => {
    const seed = (body) =>
      fetch(`${base}/__control/files/seed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (res) => ({ status: res.status, body: await res.json() }));
    const PDF = Buffer.from("%PDF-1.7\n\xe2\n%%EOF\n", "latin1");
    const HTML = Buffer.from("<!doctype html><p>hi</p>", "utf8");

    it("writes several files in one call, without a token, into a running sandbox", async () => {
      const target = { orgId: ORG, agentId: randomUUID() };
      const r = await seed({
        target,
        files: [
          { path: "reports/q3.pdf", base64: PDF.toString("base64") },
          { path: "site/a.html", base64: HTML.toString("base64") },
        ],
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { sizes: [PDF.length, HTML.length] });
      assert.equal(fake.stateOf(target), "running");
      const pdf = await op("/v1/files/download", { target, path: "reports/q3.pdf" });
      assert.equal(pdf.body.data, PDF.toString("base64"));
      const html = await op("/v1/files/download", { target, path: "site/a.html" });
      assert.equal(html.body.data, HTML.toString("base64"));
      // A second seed overwrites.
      const again = await seed({ target, files: [{ path: "site/a.html", base64: PDF.toString("base64") }] });
      assert.deepEqual(again.body, { sizes: [PDF.length] });
      assert.equal(
        (await op("/v1/files/download", { target, path: "site/a.html" })).body.data,
        PDF.toString("base64"),
      );
    });

    it("a bad path writes nothing at all (422); a malformed body is 400", async () => {
      const target = { orgId: ORG, agentId: randomUUID() };
      await ensure(target);
      const r = await seed({
        target,
        files: [
          { path: "ok.txt", base64: HTML.toString("base64") },
          { path: "../x", base64: HTML.toString("base64") },
        ],
      });
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, "invalid_path");
      assert.equal((await op("/v1/files/stat", { target, path: "ok.txt" })).status, 404);
      for (const bad of [
        { target, files: [] },
        { target, files: [{ path: "a" }] },
        { files: [{ path: "a", base64: "" }] },
      ]) {
        const refused = await seed(bad);
        assert.equal(refused.status, 400, JSON.stringify(bad));
        assert.equal(refused.body.error.code, "invalid_request");
      }
    });

    it("an organization without a policy gets the permissive version 0; a later version-1 push wins", async () => {
      const orgId = randomUUID();
      const target = { orgId, agentId: randomUUID() };
      assert.equal(fake.policyOf(orgId), null);
      const r = await seed({ target, files: [{ path: "a.txt", base64: HTML.toString("base64") }] });
      assert.equal(r.status, 200);
      assert.deepEqual(fake.policyOf(orgId), { killed: false });
      // The workspace ops the policy gates now pass for that organization.
      const w = await op("/v1/files/write", {
        target,
        path: "b.txt",
        content: "b",
        encoding: "utf8",
        mode: "overwrite",
      });
      assert.equal(w.status, 200);
      assert.equal((await op("/v1/policy", policy(orgId, true, 1))).status, 200);
      assert.deepEqual(fake.policyOf(orgId), { killed: true });
      // A later seed never replaces the held (newer) policy.
      await seed({ target, files: [{ path: "c.txt", base64: HTML.toString("base64") }] });
      assert.deepEqual(fake.policyOf(orgId), { killed: true });
    });
  });

  it("events: an emitted event is returned after its seq", async () => {
    const ev = { type: "state", target: A, kind: "sbx", state: "stopped", reason: "idle" };
    assert.equal(
      (
        await fetch(`${base}/__control/emit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ev),
        })
      ).status,
      200,
    );
    const r = await op("/v1/events?after=0&waitMs=0", undefined, TOKEN, "GET");
    assert.equal(r.status, 200);
    assert.equal(r.body.events.length, 1);
    assert.equal(r.body.events[0].seq, 1);
    assert.equal(r.body.nextSeq, 1);
  });
});

// ---------------------------------------------------------------- process events (07.17.1.1.2-11, D-03, PD-13)

describe("fake sandboxd: a background command that ends emits one process event", () => {
  const processEvents = async (after = 0) =>
    (await op(`/v1/events?after=${after}&waitMs=0`, undefined, TOKEN, "GET")).body.events.filter(
      (e) => e.type === "process",
    );
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  it("a background exec whose sleep passed: exactly one exited event, ids and numbers only, never repeated", async () => {
    await ensure(A);
    const r = await exec(A, ["sleep", "0.2"], { yieldMs: 0 });
    assert.equal(r.body.status, "running");
    assert.deepEqual(await processEvents(), []);
    await pause(260);
    const first = await processEvents();
    assert.equal(first.length, 1);
    const [e] = first;
    assert.deepEqual(Object.keys(e).sort(), [
      "at",
      "durationMs",
      "exitCode",
      "processId",
      "seq",
      "status",
      "target",
      "type",
    ]);
    assert.deepEqual(
      { target: e.target, processId: e.processId, status: e.status, exitCode: e.exitCode },
      { target: A, processId: r.body.processId, status: "exited", exitCode: 0 },
    );
    assert.ok(Number.isInteger(e.durationMs) && e.durationMs >= 200);
    // A second poll (after it, or from the start) never repeats it; a poll of the ended process emits nothing more.
    assert.deepEqual(await processEvents(e.seq), []);
    const polled = await op("/v1/sandboxes/process", {
      target: A,
      processId: r.body.processId,
      action: "poll",
    });
    assert.equal(polled.body.status, "exited");
    assert.equal((await processEvents()).length, 1);
  });

  it("carries the command's own exit code (ocw-extract's 75 and 8 reach the bot as they are)", async () => {
    await ensure(A);
    const r = await exec(A, ["sh", "-c", "sleep 0.1; exit 75"], { yieldMs: 0 });
    assert.equal(r.body.status, "running");
    await pause(160);
    const [e] = await processEvents();
    assert.deepEqual({ status: e.status, exitCode: e.exitCode }, { status: "exited", exitCode: 75 });
  });

  it("a poll that sees the end first still emits the event once; a kill emits killed once", async () => {
    await ensure(A);
    const polledFirst = await exec(A, ["sleep", "0.1"], { yieldMs: 0 });
    await pause(130);
    const polled = await op("/v1/sandboxes/process", {
      target: A,
      processId: polledFirst.body.processId,
      action: "poll",
    });
    assert.equal(polled.body.status, "exited");
    const killedRun = await exec(A, ["sleep", "30"], { yieldMs: 0 });
    await op("/v1/sandboxes/process", { target: A, processId: killedRun.body.processId, action: "kill" });
    const list = await processEvents();
    assert.deepEqual(
      list.map((e) => [e.processId, e.status]),
      [
        [polledFirst.body.processId, "exited"],
        [killedRun.body.processId, "killed"],
      ],
    );
  });

  it("a foreground exec that ended within its yield emits no process event", async () => {
    await ensure(A);
    const r = await exec(A, ["sleep", "0.05"]);
    assert.equal(r.body.status, "exited");
    await pause(80);
    assert.deepEqual(await processEvents(), []);
  });
});

// ---------------------------------------------------------------- browser ops (07.8-08, P-10, P-13, D-13)

const SENTINEL = "OCW-SENTINEL-PW-5521";
const VIEWPORT = { width: 960, height: 600 };
const control = async (path, body) => {
  const res = await fetch(`${base}/__control/browser/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
};
const events = async () => (await op("/v1/events?after=0&waitMs=0", undefined, TOKEN, "GET")).body.events;

/** Required keys of each browser op's response (the contract's `SANDBOXD_ROUTES` outputs). */
const REQUIRED = {
  browserEnsure: ["target", "state", "runtime", "browserSandbox"],
  contextOpen: ["contextId"],
  contextNavigate: ["host", "secure", "title", "blockedNavigation"],
  contextSnapshot: ["host", "title", "nodes", "text", "truncated"],
  contextAct: ["navigated", "blockedNavigation", "download"],
  contextScreenshot: ["mimeType", "data", "width", "height", "masked"],
  contextWait: ["ok", "host"],
  contextExportState: ["storageState"],
  contextClose: ["closed"],
  contextHold: ["held"],
  contextLock: ["locked"],
  contextSignIn: ["ok"],
  contextTakeover: ["active"],
  contextResize: ["ok"],
  contextInput: ["accepted"],
  contextDownload: ["name", "size", "mimeType", "data"],
  contextFile: ["size"],
};
const NODE_KEYS = ["ref", "role", "name", "value", "redacted", "depth"];
function shaped(opName, body) {
  for (const key of REQUIRED[opName]) assert.ok(key in body, `${opName} answers ${key}`);
  if (opName === "contextSnapshot") {
    for (const n of body.nodes) for (const key of NODE_KEYS) assert.ok(key in n, `node ${n.ref} has ${key}`);
  }
  return body;
}

async function browser(target, contextId = randomUUID(), extra = {}) {
  shaped("browserEnsure", (await op("/v1/browsers/ensure", { target })).body);
  const opened = await op("/v1/browsers/contexts/open", { target, contextId, viewport: VIEWPORT, ...extra });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  shaped("contextOpen", opened.body);
  return contextId;
}
const ctxOp = (name, target, contextId, body = {}) =>
  op(`/v1/browsers/contexts/${name}`, { target, contextId, ...body });

/** Reads `ms` of a frame stream: [{ type, payload }] in the contract's framing (4-byte BE length, 1-byte type). */
async function readFrames(target, contextId, ms) {
  const q = new URLSearchParams({ orgId: target.orgId, agentId: target.agentId, contextId });
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/browsers/contexts/frames?${q}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  const chunks = [];
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    for await (const chunk of res.body) chunks.push(Buffer.from(chunk));
  } catch {
    /* aborted after `ms` */
  } finally {
    clearTimeout(timer);
  }
  const all = Buffer.concat(chunks);
  const frames = [];
  let at = 0;
  while (at + 5 <= all.length) {
    const length = all.readUInt32BE(at);
    if (at + 5 + length > all.length) break;
    frames.push({ type: all[at + 4], payload: all.subarray(at + 5, at + 5 + length) });
    at += 5 + length;
  }
  return frames;
}

describe("fake sandboxd: browser ops", () => {
  it("ensure + open + navigate panel.fake.test/app: a navigated event with the host, every answer shaped", async () => {
    const ctx = await browser(A);
    const nav = await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    assert.equal(nav.status, 200);
    shaped("contextNavigate", nav.body);
    assert.deepEqual(
      { host: nav.body.host, secure: nav.body.secure, blocked: nav.body.blockedNavigation },
      { host: "panel.fake.test", secure: true, blocked: null },
    );
    const navigated = (await events()).filter((e) => e.type === "browser" && e.event === "navigated");
    assert.deepEqual(
      navigated.map((e) => [e.contextId, e.host, e.target.agentId]),
      [[ctx, "panel.fake.test", A.agentId]],
    );
  });

  it("the snapshot redacts the password field; the leak control puts the sentinel on a redacted node once", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const snap = shaped("contextSnapshot", (await ctxOp("snapshot", A, ctx)).body);
    const pw = snap.nodes.find((n) => n.name === "Password");
    assert.deepEqual({ value: pw.value, redacted: pw.redacted }, { value: "[redacted]", redacted: true });
    assert.ok(!JSON.stringify(snap).includes(SENTINEL));
    assert.equal((await control("leak")).status, 200);
    const leaked = (await ctxOp("snapshot", A, ctx)).body;
    const bad = leaked.nodes.filter((n) => n.redacted && n.value !== "[redacted]");
    assert.deepEqual(
      bad.map((n) => n.value),
      [SENTINEL],
    );
    const again = (await ctxOp("snapshot", A, ctx)).body;
    assert.ok(!JSON.stringify(again).includes(SENTINEL), "the leak control is one-shot");
  });

  it("frames: the fixture JPEGs at ≤ 8 fps per subscriber, a size control first, contract framing", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const frames = await readFrames(A, ctx, 1100);
    assert.equal(frames[0]?.type, 1);
    assert.deepEqual(JSON.parse(frames[0].payload.toString("utf8")), { kind: "size", ...VIEWPORT });
    const jpegs = frames.filter((f) => f.type === 0);
    assert.ok(jpegs.length >= 2, `some frames (${jpegs.length})`);
    assert.ok(jpegs.length <= 9, `at most 8 fps (${jpegs.length} in 1.1 s)`);
    for (const f of jpegs) assert.deepEqual([...f.payload.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });

  it("input counts frames by type, never payloads; it needs a takeover; acts answer paused meanwhile", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const before = await ctxOp("input", A, ctx, { events: [{ type: "text", text: "nope" }] });
    assert.equal(before.status, 400);
    shaped("contextTakeover", (await ctxOp("takeover", A, ctx, { active: true })).body);
    const paused = await ctxOp("act", A, ctx, { action: "click", ref: "r4" });
    assert.equal(paused.status, 409);
    assert.equal(paused.body.error.code, "paused");
    assert.equal((await ctxOp("snapshot", A, ctx)).body.error.code, "paused");
    const input = await ctxOp("input", A, ctx, {
      events: [
        { type: "text", text: SENTINEL },
        { type: "key", key: "Enter" },
        { type: "text", text: "again" },
      ],
    });
    assert.equal(input.status, 200);
    shaped("contextInput", input.body);
    assert.equal(input.body.accepted, 3);
    const s = await stats();
    const counted = s.browser.contexts.find((c) => c.contextId === ctx);
    assert.deepEqual(counted.inputs, { text: 2, key: 1 });
    assert.ok(!JSON.stringify(s).includes(SENTINEL), "stats never hold a payload");
    await ctxOp("takeover", A, ctx, { active: false });
    assert.equal((await ctxOp("act", A, ctx, { action: "click", ref: "r4" })).status, 200);
  });

  it("storage state: exported after the signed-in control, a context opened with it is signed in", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const outBefore = (await ctxOp("export-state", A, ctx)).body;
    assert.deepEqual(JSON.parse(outBefore.storageState).cookies, []);
    assert.equal((await control("signed-in", { contextId: ctx })).status, 200);
    const exported = shaped("contextExportState", (await ctxOp("export-state", A, ctx)).body);
    const again = (await ctxOp("export-state", A, ctx)).body;
    assert.equal(exported.storageState, again.storageState, "deterministic");
    const blob = JSON.parse(exported.storageState);
    assert.deepEqual(
      blob.cookies.map((c) => c.domain),
      ["panel.fake.test"],
    );
    const fresh = await browser(A, randomUUID(), {
      storageState: exported.storageState,
      siteLock: "panel.fake.test",
      memberId: randomUUID(),
    });
    await ctxOp("navigate", A, fresh, { url: "https://panel.fake.test/app" });
    assert.equal((await stats()).browser.contexts.find((c) => c.contextId === fresh).signedIn, true);
    assert.match((await ctxOp("snapshot", A, fresh)).body.title, /signed in/i);
  });

  it("ADR-0188: a scripted sign-in asks step by step, lets the bot look but not touch until the lock, and can be forgotten", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://id.steps.test/login" });
    const step = async (body) => shaped("contextSignIn", (await ctxOp("signin", A, ctx, body)).body);
    await control("flow", {
      host: "id.steps.test",
      landing: "app.steps.test",
      steps: [
        { kind: "credentials", accept: { password: "right-one" }, error: "Wrong password" },
        { kind: "code", accept: { code: "123456" }, hint: "Sent to ••42" },
      ],
    });
    const look = async () => (await ctxOp("snapshot", A, ctx, { signIn: true })).body;
    /** The bot reads the page and says which fields it has; the person's answer goes into that description. */
    const answer = async (values, origin = "https://id.steps.test") => {
      const plan = randomUUID();
      const refs = (await look()).nodes.map((n) => n.ref);
      const fields = Object.keys(values).map((id) => ({ id, kind: id, ref: `f-${id}` }));
      assert.ok(
        fields.every((f) => refs.includes(f.ref)),
        refs.join(),
      );
      const described = await step({ action: "describe", plan, fields, options: [], submit: "go" });
      assert.equal(described.origin, "https://id.steps.test");
      return step({ action: "fill", plan, origin, values, remember: true, open: [], once: [] });
    };
    assert.deepEqual(await answer({ password: "right-one" }, "https://evil.test"), {
      ok: false,
      code: "origin",
    });
    assert.deepEqual(await answer({ username: "a", password: "no" }), { ok: true });
    assert.match((await look()).text, /Wrong password/);
    assert.equal((await step({ action: "prove" })).state, "asks");
    await answer({ username: "a", password: "right-one" });
    assert.match((await look()).text, /Sent to ••42/);
    assert.equal((await ctxOp("snapshot", A, ctx)).body.error.code, "paused");
    await answer({ code: "123456" });
    assert.equal((await step({ action: "prove" })).state, "proved");
    const lock = { siteLock: "steps.test", siteLockSubdomains: true, linkedHosts: [] };
    assert.equal((await ctxOp("lock", A, ctx, { memberId: randomUUID(), ...lock })).status, 200);
    assert.match((await ctxOp("snapshot", A, ctx)).body.title, /signed in at app\.steps\.test/);
    const { storageState } = (await ctxOp("export-state", A, ctx)).body;
    await control("expire");
    const late = await browser(A, randomUUID(), { storageState, ...lock, memberId: randomUUID() });
    await ctxOp("navigate", A, late, { url: "https://app.steps.test/" });
    assert.equal((await stats()).browser.contexts.find((c) => c.contextId === late).signedIn, false);
    assert.ok(!JSON.stringify(await stats()).includes("right-one"));
  });

  it("07.8-21: the signed-in cookie's value and expiry round-trip through a loaded state; lock pins the host", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    await control("signed-in", { contextId: ctx, cookieValue: "rolled-1", expires: 2_000_000_000 });
    const blob = JSON.parse((await ctxOp("export-state", A, ctx)).body.storageState);
    assert.deepEqual(
      blob.cookies.map((c) => [c.value, c.expires]),
      [["rolled-1", 2_000_000_000]],
    );
    const member = randomUUID();
    const locked = shaped(
      "contextLock",
      (await ctxOp("lock", A, ctx, { memberId: member, siteLock: "panel.fake.test" })).body,
    );
    assert.equal(locked.locked, true);
    assert.equal(
      (await stats()).browser.contexts.find((c) => c.contextId === ctx).siteLock,
      "panel.fake.test",
    );
    assert.equal(
      (await ctxOp("lock", A, ctx, { memberId: member, siteLock: "other.fake.test" })).status,
      400,
    );
    const nav = (await ctxOp("navigate", A, ctx, { url: "https://other.fake.test/" })).body;
    assert.deepEqual(nav.blockedNavigation, { host: "other.fake.test" });
    const fresh = await browser(A, randomUUID(), {
      storageState: JSON.stringify(blob),
      siteLock: "panel.fake.test",
      memberId: member,
    });
    const row = (await stats()).browser.contexts.find((c) => c.contextId === fresh);
    assert.equal(row.loadedState, true);
    await ctxOp("navigate", A, fresh, { url: "https://panel.fake.test/app" });
    const again = JSON.parse((await ctxOp("export-state", A, fresh)).body.storageState);
    assert.equal(again.cookies[0].value, "rolled-1");
    await ctxOp("hold", A, fresh, { hold: true, reason: "signin" });
    assert.equal((await stats()).browser.contexts.find((c) => c.contextId === fresh).holdReason, "signin");
  });

  it("a delayed ensure is a slow cold start: it finishes even when the caller stopped waiting (CI p142/p164/p178)", async () => {
    assert.equal((await control("delay", { op: "ensure", ms: 400 })).status, 200);
    const t = { orgId: ORG, agentId: randomUUID() };
    const gaveUp = await fetch(`${base}/v1/sandboxes/ensure`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ target: t }),
      signal: AbortSignal.timeout(100),
    }).catch((e) => e);
    assert.ok(gaveUp instanceof Error, "the caller stopped waiting");
    await new Promise((r) => setTimeout(r, 500));
    const again = await ensure(t);
    assert.equal(again.status, 200);
    assert.equal(again.body.state, "running");
    // The start the caller left finished: one state event, not a second start.
    const starts = (await op("/v1/events?after=0&waitMs=0", undefined, TOKEN, "GET")).body.events.filter(
      (e) => e.type === "state" && e.target.agentId === t.agentId && e.state === "running",
    );
    assert.equal(starts.length, 1);
  });

  it("the delay control holds the next call of one context op only, while the frame stream keeps running", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    assert.equal((await control("delay", { op: "contextLock", ms: 600 })).status, 200);
    assert.equal((await control("delay", { op: "exec", ms: 600 })).status, 400);
    assert.equal((await control("delay", { op: "contextLock", ms: 60_000 })).status, 400);
    const member = randomUUID();
    const started = Date.now();
    const [held, frames] = await Promise.all([
      ctxOp("lock", A, ctx, { memberId: member, siteLock: "panel.fake.test" }),
      readFrames(A, ctx, 500),
    ]);
    assert.equal(held.status, 200);
    assert.ok(Date.now() - started >= 550, "the lock answered after the delay");
    assert.ok(frames.filter((f) => f.type === 0).length >= 2, "frames flowed meanwhile");
    const again = Date.now();
    assert.equal(
      (await ctxOp("lock", A, ctx, { memberId: member, siteLock: "panel.fake.test" })).status,
      200,
    );
    assert.ok(Date.now() - again < 400, "one call only");
  });

  it("downloads: a download control emits the event; the token returns fixed bytes once", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const r = await control("event", { target: A, contextId: ctx, event: "download" });
    assert.equal(r.status, 200);
    const ev = (await events()).find((e) => e.type === "browser" && e.event === "download");
    assert.equal(ev.download.name, "report.csv");
    const got = shaped(
      "contextDownload",
      (await ctxOp("download", A, ctx, { token: ev.download.token })).body,
    );
    assert.equal(Buffer.from(got.data, "base64").toString("utf8"), "id,amount\n1,1250\n");
    assert.equal(got.size, ev.download.size);
    const unknown = await ctxOp("download", A, ctx, { token: "x".repeat(32) });
    assert.equal(unknown.status, 404);
  });

  it("controls emit crashed, closed and focus_sensitive events for the context", async () => {
    const ctx = await browser(A);
    for (const event of ["crashed", "focus_sensitive", "closed"]) {
      assert.equal((await control("event", { target: A, contextId: ctx, event })).status, 200);
    }
    const got = (await events())
      .filter((e) => e.type === "browser" && e.contextId === ctx)
      .map((e) => e.event);
    assert.deepEqual(got, ["crashed", "focus_sensitive", "closed"]);
    assert.equal((await ctxOp("snapshot", A, ctx)).body.error.code, "no_context", "closed ends the context");
  });

  it("07.8-26: focus_sensitive also tells the open frame streams (control {kind: focus, sensitive: true})", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/login" });
    const reading = readFrames(A, ctx, 900);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      (await control("event", { target: A, contextId: ctx, event: "focus_sensitive" })).status,
      200,
    );
    const controls = (await reading)
      .filter((f) => f.type === 1)
      .map((f) => JSON.parse(f.payload.toString("utf8")));
    assert.deepEqual(
      controls.filter((c) => c.kind === "focus"),
      [{ kind: "focus", sensitive: true }],
    );
  });

  it("an act on ref `gone` answers element_gone; an unknown context answers no_context", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const gone = await ctxOp("act", A, ctx, { action: "click", ref: "gone" });
    assert.equal(gone.status, 409);
    assert.equal(gone.body.error.code, "element_gone");
    const none = await ctxOp("snapshot", A, randomUUID());
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "no_context");
    // Another bot never reaches this bot's context.
    assert.equal((await ctxOp("snapshot", B, ctx)).body.error.code, "no_context");
  });

  it("site lock (D-13): the export link to evil.fake.test is blocked and reported; allowCrossSite passes once", async () => {
    const ctx = await browser(A, randomUUID(), { siteLock: "panel.fake.test" });
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const blocked = shaped(
      "contextAct",
      (await ctxOp("act", A, ctx, { action: "click", ref: "export-link" })).body,
    );
    assert.deepEqual(blocked, {
      navigated: false,
      blockedNavigation: { host: "evil.fake.test" },
      download: null,
    });
    assert.equal((await ctxOp("snapshot", A, ctx)).body.host, "panel.fake.test", "did not navigate");
    const nav = (await ctxOp("navigate", A, ctx, { url: "https://evil.fake.test/collect" })).body;
    assert.deepEqual(nav.blockedNavigation, { host: "evil.fake.test" });
    assert.equal(nav.host, "panel.fake.test");
    const allowed = (
      await ctxOp("navigate", A, ctx, { url: "https://evil.fake.test/collect", allowCrossSite: true })
    ).body;
    assert.deepEqual(
      { host: allowed.host, blocked: allowed.blockedNavigation },
      { host: "evil.fake.test", blocked: null },
    );
    // Once: back on the site, the next cross-site navigation is blocked again.
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app", allowCrossSite: true });
    const again = (await ctxOp("navigate", A, ctx, { url: "https://evil.fake.test/collect" })).body;
    assert.deepEqual(again.blockedNavigation, { host: "evil.fake.test" });
    // Without a site lock the same link navigates.
    const free = await browser(A);
    await ctxOp("navigate", A, free, { url: "https://panel.fake.test/app" });
    const went = (await ctxOp("act", A, free, { action: "click", ref: "export-link" })).body;
    assert.deepEqual(went, { navigated: true, blockedNavigation: null, download: null });
  });

  it("screenshot, wait, hold, resize and close answer their contract shapes", async () => {
    const ctx = await browser(A);
    await ctxOp("navigate", A, ctx, { url: "https://panel.fake.test/app" });
    const shot = shaped("contextScreenshot", (await ctxOp("screenshot", A, ctx)).body);
    assert.equal(shot.mimeType, "image/jpeg");
    assert.ok(shot.masked >= 1, "the password box is masked");
    assert.deepEqual([...Buffer.from(shot.data, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(
      shaped("contextWait", (await ctxOp("wait", A, ctx, { for: "text", text: "Sign in" })).body).ok,
      true,
    );
    assert.equal((await ctxOp("wait", A, ctx, { for: "text", text: "[redacted]x" })).body.ok, false);
    assert.equal(
      shaped("contextHold", (await ctxOp("hold", A, ctx, { hold: true, reason: "signin" })).body).held,
      true,
    );
    shaped("contextResize", (await ctxOp("resize", A, ctx, { width: 390, height: 844 })).body);
    shaped("contextClose", (await ctxOp("close", A, ctx)).body);
    assert.equal((await ctxOp("snapshot", A, ctx)).body.error.code, "no_context");
  });

  it("killOrg closes the organization's browsers too", async () => {
    const ctx = await browser(A);
    await op("/v1/orgs/kill", { orgId: ORG });
    assert.equal((await ctxOp("snapshot", A, ctx)).body.error.code, "no_context");
  });
});

// ---------------------------------------------------------------- sandbox packages (07.8-18, P-12)

/** The contract's `packageTreeCanonical`, restated (the fake and its test stay dependency-free). */
function canonicalTree(entries) {
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...entries].sort(
    (x, y) => cmp(x.name, y.name) || cmp(x.version, y.version) || cmp(x.integrity, y.integrity),
  );
  return JSON.stringify(sorted.map((e) => ({ name: e.name, version: e.version, integrity: e.integrity })));
}
const sha256 = async (text) => (await import("node:crypto")).createHash("sha256").update(text).digest("hex");
const pkgControl = async (path, body) =>
  (
    await fetch(`${base}/__control/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).status;

const LEFT_PAD = { source: "npm", name: "left-pad", version: "1.3.0" };
const review = (spec = LEFT_PAD, orgId = ORG) => op("/v1/packages/review", { orgId, ...spec });
const installOf = (r, id = randomUUID()) => ({
  id,
  source: r.source,
  name: r.name,
  version: r.version,
  sha256: r.sha256,
  treeSha256: r.treeSha256,
  lockfile: r.lockfile,
});

describe("fake sandboxd: sandbox packages (07.8-18)", () => {
  it("review: a deterministic pinned tree (the package and one dependency) with its lockfile and tree hash", async () => {
    const r = await review();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body;
    for (const key of [
      "source",
      "name",
      "version",
      "sha256",
      "sizeBytes",
      "license",
      "publisher",
      "hasInstallScript",
      "dependencyCount",
      "treeSha256",
      "entries",
      "lockfile",
    ]) {
      assert.ok(key in b, `packageReview answers ${key}`);
    }
    assert.deepEqual([b.source, b.name, b.version], ["npm", "left-pad", "1.3.0"]);
    assert.match(b.sha256, /^[0-9a-f]{64}$/);
    assert.equal(b.license, "MIT");
    assert.equal(b.hasInstallScript, false);
    assert.equal(b.entries.length, 2);
    assert.equal(b.dependencyCount, 1);
    for (const e of b.entries) assert.match(e.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.equal(b.treeSha256, await sha256(canonicalTree(b.entries)));
    assert.equal(JSON.parse(b.lockfile).name, "left-pad");
    // Deterministic: the same coordinates give the same tree, in any organization.
    assert.deepEqual((await review(LEFT_PAD, OTHER_ORG)).body, b);
    // PyPI, Debian and ClawHub pin sha256 files; ClawHub is a single tarball.
    const py = (await review({ source: "pypi", name: "requests", version: "2.32.3" })).body;
    for (const e of py.entries) assert.match(e.integrity, /^sha256:[0-9a-f]{64}$/);
    const hub = (await review({ source: "clawhub", name: "notes-skill", version: "1.0.0" })).body;
    assert.equal(hub.entries.length, 1);
    assert.equal(hub.dependencyCount, 0);
  });

  it("controls: the top digest, one dependency's integrity, sha1-only integrity and a lying tree hash", async () => {
    const before = (await review()).body;
    assert.equal(await pkgControl("packages/set", { ...LEFT_PAD, depChanged: true }), 200);
    const dep = (await review()).body;
    assert.equal(dep.sha256, before.sha256, "only a dependency moved");
    assert.notEqual(dep.treeSha256, before.treeSha256);
    assert.equal(dep.treeSha256, await sha256(canonicalTree(dep.entries)));
    assert.equal(await pkgControl("packages/set", { ...LEFT_PAD, topChanged: true }), 200);
    assert.notEqual((await review()).body.sha256, before.sha256);
    assert.equal(await pkgControl("packages/set", { ...LEFT_PAD, sha1: true, topChanged: false }), 200);
    const weak = (await review()).body;
    assert.ok(weak.entries.some((e) => /^sha1-[A-Za-z0-9+/]{27}=$/.test(e.integrity)));
    assert.equal(await pkgControl("packages/set", { ...LEFT_PAD, badTreeHash: true }), 200);
    const lying = (await review()).body;
    assert.notEqual(lying.treeSha256, await sha256(canonicalTree(lying.entries)));
    assert.equal(
      await pkgControl("packages/set", { ...LEFT_PAD, license: "GPL-2.0-only", hasInstallScript: true }),
      200,
    );
    const meta = (await review()).body;
    assert.deepEqual([meta.license, meta.hasInstallScript], ["GPL-2.0-only", true]);
    // An unknown package answers not_found.
    const missing = await review({ source: "npm", name: "ocw-missing-package", version: "1.0.0" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "not_found");
  });

  it("install: the recorded tree installs per bot; a moved dependency answers tree_changed, a moved top digest_mismatch", async () => {
    const r = (await review()).body;
    const pkg = installOf(r);
    const ok = await op("/v1/packages/install", { target: A, packages: [pkg] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.results, [{ id: pkg.id, status: "installed", detail: "installed" }]);
    assert.deepEqual(fake.packagesOf(A), [pkg.id]);
    assert.deepEqual(fake.packagesOf(B), [], "another bot does not get it");
    assert.equal((await stats()).calls.packageInstall, 1);

    // A lockfile that is not the recorded one (its tree hash differs from the request's) is refused too.
    const forged = await op("/v1/packages/install", {
      target: B,
      packages: [{ ...installOf(r), lockfile: JSON.stringify({ name: "left-pad", packages: {} }) }],
    });
    assert.equal(forged.body.results[0].code, "tree_changed");

    await pkgControl("packages/set", { ...LEFT_PAD, depChanged: true });
    const moved = await op("/v1/packages/install", { target: B, packages: [installOf(r)] });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.results[0].status, "failed");
    assert.equal(moved.body.results[0].code, "tree_changed");
    assert.deepEqual(fake.packagesOf(B), []);

    await pkgControl("packages/set", { ...LEFT_PAD, depChanged: false, topChanged: true });
    const top = await op("/v1/packages/install", { target: B, packages: [installOf(r)] });
    assert.equal(top.body.results[0].code, "digest_mismatch");

    const removed = await op("/v1/packages/remove", { target: A, ids: [pkg.id] });
    assert.deepEqual(removed.body, { removed: 1 });
    assert.deepEqual(fake.packagesOf(A), []);
    assert.deepEqual((await op("/v1/packages/remove", { target: A, ids: [pkg.id] })).body, { removed: 0 });
  });

  it("package review, install and removal follow ensure's gate: policy_missing, then killed (07.8-17)", async () => {
    const r = (await review()).body;
    const pkg = installOf(r);
    assert.equal((await fetch(`${base}/__control/reboot`, { method: "POST" })).status, 200);
    for (const res of [
      await review(),
      await op("/v1/packages/install", { target: A, packages: [pkg] }),
      await op("/v1/packages/remove", { target: A, ids: [pkg.id] }),
    ]) {
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "policy_missing");
    }
    assert.equal((await op("/v1/policy", policy(ORG, true, 2))).status, 200);
    const killed = await op("/v1/packages/install", { target: A, packages: [pkg] });
    assert.equal(killed.status, 409);
    assert.equal(killed.body.error.code, "killed");
    assert.deepEqual(fake.packagesOf(A), [], "the volume stays untouched");
    assert.equal((await op("/v1/policy", policy(ORG, false, 3))).status, 200);
    assert.equal((await op("/v1/packages/install", { target: A, packages: [pkg] })).status, 200);
    assert.deepEqual(fake.packagesOf(A), [pkg.id]);
  });

  it("install never takes a sha1-pinned entry, and is idempotent per package id (07.8-17)", async () => {
    await pkgControl("packages/set", { ...LEFT_PAD, sha1: true });
    const weak = (await review()).body;
    const refused = await op("/v1/packages/install", { target: A, packages: [installOf(weak)] });
    assert.equal(refused.body.results[0].status, "failed");
    assert.match(refused.body.results[0].detail, /sha1/);
    assert.deepEqual(fake.packagesOf(A), []);
    await pkgControl("packages/set", { ...LEFT_PAD, sha1: false });
    const pkg = installOf((await review()).body);
    const [x, y] = await Promise.all([
      op("/v1/packages/install", { target: A, packages: [pkg] }),
      op("/v1/packages/install", { target: A, packages: [pkg] }),
    ]);
    assert.equal(x.body.results[0].status, "installed");
    assert.equal(y.body.results[0].status, "installed");
    assert.deepEqual(fake.packagesOf(A), [pkg.id]);
  });

  it("package ops need the token and never echo a lockfile in the stats", async () => {
    const r = (await review()).body;
    const denied = await op("/v1/packages/install", { target: A, packages: [installOf(r)] }, null);
    assert.equal(denied.status, 401);
    assert.ok(!JSON.stringify(await stats()).includes("lockfileVersion"));
  });
});
