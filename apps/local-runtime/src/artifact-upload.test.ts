import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SessionArtifactUploadAuthority,
  type SessionArtifactUploadInstruction,
  SessionArtifactUploadRequest,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createArtifactUploader } from "./artifact-upload.js";
import type { CheckedSessionArtifact } from "./session-artifact.js";
import { prepareSessionArtifact } from "./session-artifact.js";
import { SessionInventory } from "./session-inventory.js";

it("binds the inspected descriptor to the selected command at upload", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "artifact-source-")));
  const checkout = {
    revision: { kind: "non_git" } as const,
    physical: { cwd, root: cwd, git: false },
    assertCurrent: async () => {},
  };
  const files = new SessionInventory(cwd, checkout);
  const session = { sessionId: randomUUID(), cwd, checkout, files };
  const signal = new AbortController().signal;
  try {
    const path = "sample.md";
    writeFileSync(join(cwd, path), "# Fixture\n");
    const lookup = await files.lookup({ kind: "search", prefix: path }, signal, () => true);
    if (!lookup.ok || lookup.files.length !== 1) throw Error("Missing selection");
    const selection = lookup.files[0]!;
    const command = {
      sessionId: session.sessionId,
      transferId: randomUUID(),
      selectionIdentity: selection.identity,
      checkoutGeneration: files.generation,
      policyRevision: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    let matches = false;
    const result = await prepareSessionArtifact({
      contentType: "text/markdown",
      command,
      selection,
      active: () => session,
      signal,
      authorize: async () => ({ ...command, mode: "enabled", maxBytes: 1024 }),
      upload: async (source) => {
        const hash = createHash("sha256");
        for await (const chunk of source.body) hash.update(chunk);
        matches =
          hash.digest("hex") === source.manifest.sha256 &&
          source.command?.transferId === command.transferId &&
          source.command.sessionId === session.sessionId &&
          Object.isFrozen(source.command);
      },
    });
    expect(result.ok).toBe(true);
    expect(matches).toBe(true);
  } finally {
    files.retire();
    rmSync(cwd, { recursive: true, force: true });
  }
});

function testCertificate() {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-key",
      "/dev/stdin",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { input: key, stdio: ["pipe", "pipe", "ignore"] },
  );
  return { key, cert };
}
const token = randomUUID();
const tls = testCertificate();
let origin = "",
  instructions = 0,
  writes = 0,
  violations = 0;
let reply: unknown;
let status = 200;
let redirect = false;
let interrupted = false;
const server = createServer(tls, async (req, res) => {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    if (
      req.method === "POST" &&
      req.url?.startsWith("/prefix/api/v1/runtime/artifacts/") &&
      req.url.endsWith("/upload")
    ) {
      instructions++;
      const parsed = SessionArtifactUploadRequest.safeParse(JSON.parse(body.toString("utf8")));
      if (req.headers.authorization !== `Bearer ${token}` || !parsed.success) violations++;
      if (redirect) res.writeHead(307, { location: `${origin}/redirected` }).end();
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    } else if (req.method === "PUT" && req.url?.startsWith("/fixture/session-artifacts/staging/")) {
      writes++;
      if (
        req.headers.authorization ||
        req.headers.cookie ||
        req.headers["content-type"] !== "application/octet-stream" ||
        req.headers["content-length"] !== String(body.length) ||
        req.headers.host !== new URL(origin).host ||
        body[0] !== 1 ||
        body.includes(Buffer.from("Synthetic input")) ||
        Object.keys(req.headers).some(
          (name) => !["connection", "content-type", "content-length", "host"].includes(name),
        )
      )
        violations++;
      if (interrupted) {
        res.writeHead(200, { "content-length": "1" });
        res.flushHeaders();
        res.destroy();
      } else res.writeHead(status, status === 307 ? { location: `${origin}/redirected` } : {}).end();
    } else {
      violations++;
      res.writeHead(403).end();
    }
    body.fill(0);
  } catch {
    res.destroy();
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
});
beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function setup() {
  const captured = Buffer.from("Synthetic input");
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const authority: SessionArtifactUploadAuthority = {
    organizationId: randomUUID(),
    sessionId: randomUUID(),
    transferId: randomUUID(),
    stagingId: randomUUID(),
    attemptId: randomUUID(),
    policyRevision: 2,
    bucket: "fixture",
    storageOrigin: origin,
    expiresAt,
  };
  const manifest = {
    sizeBytes: captured.length,
    contentType: "text/plain" as const,
    checks: "passed" as const,
    policyRevision: 2,
    sha256: createHash("sha256").update(captured).digest("hex"),
  };
  const command = {
    transferId: authority.transferId,
    sessionId: authority.sessionId,
    selectionIdentity: "a".repeat(43),
    checkoutGeneration: randomUUID(),
    policyRevision: 2,
    expiresAt,
  };
  const life = new AbortController();
  const input: CheckedSessionArtifact = {
    command,
    manifest,
    signal: life.signal,
    body: {
      async *[Symbol.asyncIterator]() {
        yield captured;
      },
    },
    assertCurrent: vi.fn(async () => {}),
  };
  const signed = new URL(`${origin}/fixture/session-artifacts/staging/${authority.stagingId}`);
  const date = `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
  signed.searchParams.set("X-Amz-Date", date);
  signed.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  signed.searchParams.set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD");
  signed.searchParams.set("X-Amz-Credential", `fixture/${date.slice(0, 8)}/garage/s3/aws4_request`);
  signed.searchParams.set("X-Amz-Expires", "30");
  signed.searchParams.set("X-Amz-Signature", "b".repeat(64));
  signed.searchParams.set("X-Amz-SignedHeaders", "content-length;content-type;host");
  signed.searchParams.set("x-id", "PutObject");
  const instruction: SessionArtifactUploadInstruction = {
    version: 1,
    method: "PUT",
    transferId: authority.transferId,
    sessionId: authority.sessionId,
    stagingId: authority.stagingId,
    attemptId: authority.attemptId,
    manifest,
    url: signed.href,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    headers: { "content-type": "application/octet-stream", "content-length": String(captured.length + 29) },
    key: randomBytes(32).toString("base64"),
  };
  const config = { serverUrl: `${origin}/prefix`, deviceJwt: async () => token, authority, ca: tls.cert };
  reply = instruction;
  redirect = false;
  interrupted = false;
  status = 200;
  return { config, input, instruction, signed, life };
}

const failed = /^Protected artifact upload failed$/;

it("submits only the verified manifest to the workspace and uploads exactly once", async () => {
  const { config, input } = setup();
  const before = { instructions, writes };
  const upload = createArtifactUploader(config);
  await upload(input);
  await expect(upload(input)).rejects.toThrow(failed);
  expect(instructions).toBe(before.instructions + 1);
  expect(writes).toBe(before.writes + 1);
  expect(violations).toBe(0);
});

it("rejects an untrusted workspace, credential-bearing origins, overrides and an expired grant before disclosing anything", async () => {
  const { config, input } = setup();
  const before = instructions;
  for (const serverUrl of [
    origin.replace("https://", "https://fixture@"),
    `${origin}?param=1`,
    `${origin}#fragment`,
    "http://example.test",
  ]) {
    await expect(createArtifactUploader({ ...config, serverUrl })(input)).rejects.toThrow(failed);
  }
  await expect(createArtifactUploader({ ...config, ca: Buffer.alloc(0) })(input)).rejects.toThrow(failed);
  const expired = { ...config.authority, expiresAt: new Date(0).toISOString() };
  await expect(createArtifactUploader({ ...config, authority: expired })(input)).rejects.toThrow(failed);
  vi.stubEnv("HTTPS_PROXY", origin);
  try {
    await expect(createArtifactUploader(config)(input)).rejects.toThrow(failed);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(instructions).toBe(before);
});

it("requires the exact authorized origin, path, signed headers, lifetime, digest and attempt before PUT", async () => {
  const { config, input, instruction, signed } = setup();
  const before = writes;
  function query(key: string, value: string) {
    const changed = new URL(signed.href);
    changed.searchParams.set(key, value);
    return changed.href;
  }
  const urls = [
    signed.href.replace("https:", "http:"),
    signed.href.replace("https://", "https://fixture@"),
    signed.href.replace("127.0.0.1", "localhost"),
    signed.href.replace("/fixture/", "/other/"),
    signed.href.replace("staging", "candidate"),
    signed.href.replace("staging", "alternate/../staging"),
    `${signed.href}#fragment`,
    `${signed.href}&X-Amz-Expires=30`,
    query("X-Amz-SignedHeaders", "host"),
    query("X-Amz-Expires", "301"),
    query("X-Amz-Date", "20200101T000000Z"),
    query("x-id", "GetObject"),
  ];
  for (const patch of [
    ...urls.map((url) => ({ url })),
    { method: "POST" },
    { key: `${"a".repeat(42)}B=` },
    { version: 2 },
    { attemptId: randomUUID() },
    { stagingId: randomUUID() },
    { transferId: randomUUID() },
    { sessionId: randomUUID() },
    { manifest: { ...instruction.manifest, sha256: "f".repeat(64) } },
    { manifest: { ...instruction.manifest, contentType: "text/markdown" } },
    { expiresAt: new Date(0).toISOString() },
    { key: "invalid" },
    { headers: { ...instruction.headers, "content-type": "text/plain" } },
    { headers: { ...instruction.headers, "content-length": "1" } },
    { headers: { ...instruction.headers, authorization: "extra" } },
    { proxy: origin },
    { extra: "x".repeat(20_000) },
  ]) {
    reply = { ...instruction, ...patch };
    await expect(createArtifactUploader(config)(input)).rejects.toThrow(failed);
  }
  expect(writes).toBe(before);
  expect(violations).toBe(0);
});

it("refuses redirects on both legs and an unsuccessful storage response without retry", async () => {
  const { config, input } = setup();
  const before = writes;
  redirect = true;
  await expect(createArtifactUploader(config)(input)).rejects.toThrow(failed);
  expect(writes).toBe(before);
  redirect = false;
  for (const code of [307, 403, 503]) {
    status = code;
    await expect(createArtifactUploader(config)(input)).rejects.toThrow(failed);
  }
  expect(writes).toBe(before + 3);
  expect(violations).toBe(0);
});

it("refuses incomplete, oversized or changed input before storage and observes cancellation", async () => {
  const before = writes;
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(128), Buffer.alloc(15)]) {
    const { config, input } = setup();
    await expect(
      createArtifactUploader(config)({
        ...input,
        body: {
          async *[Symbol.asyncIterator]() {
            yield bytes;
          },
        },
      }),
    ).rejects.toThrow(failed);
  }
  const { config, input, life } = setup();
  await expect(
    createArtifactUploader(config)({
      ...input,
      body: {
        async *[Symbol.asyncIterator]() {
          life.abort();
          yield Buffer.alloc(15);
        },
      },
    }),
  ).rejects.toThrow(failed);
  expect(writes).toBe(before);
});

it("requires the selected transfer and policy before requesting instructions", async () => {
  const { config, input } = setup();
  const before = instructions;
  for (const changed of [
    { transferId: randomUUID() },
    { sessionId: randomUUID() },
    { policyRevision: 3 },
    { expiresAt: new Date(Date.now() + 90_000).toISOString() },
  ]) {
    const authority = { ...config.authority, ...changed };
    await expect(createArtifactUploader({ ...config, authority })(input)).rejects.toThrow(failed);
  }
  expect(instructions).toBe(before);
});

it("does not confirm or retry a PUT whose reply was interrupted", async () => {
  const { config, input } = setup();
  const before = writes;
  interrupted = true;
  const upload = createArtifactUploader(config);
  await expect(upload(input)).rejects.toThrow(failed);
  await expect(upload(input)).rejects.toThrow(failed);
  expect(writes).toBe(before + 1);
});

it("withholds confirmation if the selection expires before or during PUT", async () => {
  for (const afterWrite of [false, true]) {
    const { config, input } = setup();
    const before = writes;
    let read = false;
    const source = {
      ...input,
      body: {
        async *[Symbol.asyncIterator]() {
          for await (const chunk of input.body) yield chunk;
          read = true;
        },
      },
      assertCurrent: async () => {
        if (read && (!afterWrite || writes > before)) throw Error("Selection unavailable");
      },
    };
    const upload = createArtifactUploader(config);
    await expect(upload(source)).rejects.toThrow(failed);
    expect(writes).toBe(before + Number(afterWrite));
  }
});

it("stops a stalled claim without reusing a cancelled instruction", async () => {
  const { config, input, life } = setup();
  const waiting = Promise.withResolvers<void>();
  const upload = createArtifactUploader({
    ...config,
    deviceJwt: () => {
      waiting.resolve();
      return new Promise<string>(() => {});
    },
  });
  const pending = upload(input);
  await waiting.promise;
  life.abort();
  await expect(pending).rejects.toThrow(failed);
});
