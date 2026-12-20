import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { afterAll, beforeAll, expect, it } from "vitest";
import { encryptArtifact, fixtureArtifactKeys, startArtifactStorage } from "../../testing-artifact-storage";
import {
  createSessionArtifactStorage,
  type SessionArtifactCandidate,
  type SessionArtifactScope,
} from "./session-storage";
import { s3Client } from "./storage";

let fixture: Awaited<ReturnType<typeof startArtifactStorage>>;
beforeAll(async () => {
  fixture = await startArtifactStorage();
});
afterAll(async () => {
  await fixture?.stop();
});

it("qualifies the SSE-C candidate only with protected key transport on every hop", async () => {
  const staging = randomBytes(32);
  const final = randomBytes(32);
  const { env, secrets, origin, counts } = fixture;
  const before = counts.puts;
  const signer = s3Client(origin, env.OCW_S3_REGION, {
    accessKeyId: env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: secrets.resolveSync({ provider: "env", key: "OCW_S3_SECRET_ACCESS_KEY" }),
  });
  try {
    const headers = [
      "x-amz-server-side-encryption-customer-algorithm",
      "x-amz-server-side-encryption-customer-key",
      "x-amz-server-side-encryption-customer-key-md5",
    ];
    const signed = new URL(
      await getSignedUrl(
        signer,
        new PutObjectCommand({
          Bucket: env.OCW_S3_BUCKET,
          Key: randomUUID(),
          ContentType: "application/octet-stream",
          ContentLength: 32,
          SSECustomerAlgorithm: "AES256",
          SSECustomerKey: staging.toString("base64"),
          SSECustomerKeyMD5: createHash("md5").update(staging).digest("base64"),
        }),
        { expiresIn: 60, signableHeaders: new Set(["content-type"]), unhoistableHeaders: new Set(headers) },
      ),
    );
    const names = signed.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
    expect(["content-length", "content-type", "host", ...headers].every((h) => names.includes(h))).toBe(true);
    expect(staging.equals(final)).toBe(false);
    expect(
      [staging, final].some((key) => decodeURIComponent(signed.href).includes(key.toString("base64"))),
    ).toBe(false);
    expect(signed.protocol === "https:").toBe(true);
    const protectedHop = new URL(env.OCW_S3_ENDPOINT!).protocol === "https:";
    // The supported topology cannot qualify this alternative. No customer key crosses the proxy.
    expect(protectedHop).toBe(false);
    expect(counts.puts).toBe(before);
  } finally {
    staging.fill(0);
    final.fill(0);
    signer.destroy();
  }
});

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const type = "application/octet-stream";

it("authenticates a frozen copy after a signed host PUT with a fresh client", async () => {
  const payload = randomBytes(512);
  const scope = scopeOf(payload);
  const aad = hostAad(scope);
  const stagingId = randomUUID();
  const staging = `session-artifacts/staging/${stagingId}`;
  const id = randomUUID();
  const candidate = `session-artifacts/candidate/${id}`;
  const raw = fixture.objects();
  const keys = fixtureArtifactKeys();
  const key = randomBytes(32);
  try {
    const keyRef = await keys.put(`session_artifact_key:${stagingId}:${aad}`, key);
    const body = encryptArtifact(key, aad, payload);
    const upload = await raw.presignPut(staging, type, body.byteLength, 60);
    const url = new URL(upload.url);
    expect(url.origin === fixture.origin && url.origin !== fixture.env.OCW_S3_ENDPOINT).toBe(true);
    expect((url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";").sort()).toEqual([
      "content-length",
      "content-type",
      "host",
    ]);
    expect([...url.searchParams.keys()].some((n) => n.includes("checksum"))).toBe(false);
    expect(JSON.stringify(upload).includes(key.toString("base64"))).toBe(false);
    expect(await fixture.put(upload.url, body, type)).toBe(200);
    await raw.copy(staging, candidate, type);
    await raw.remove([staging]);
    expect(await raw.head(staging)).toBeNull();
    const stored = await raw.rangeGet(candidate, body.byteLength + 1);
    expect(stored.byteLength).toBe(payload.length + 29);
    expect(Buffer.from(stored).includes(payload.subarray(0, 32))).toBe(false);
    key.fill(0);
    const owner = createSessionArtifactStorage(fixture.env, fixture.secrets, {
      mode: "enabled",
      maxBytes: 1024,
      keys,
    })!;
    const recovered = await owner.read(scope, { kind: "candidate", id, stagingId, keyRef });
    expect(
      digest(recovered) === scope.sha256,
      "A fresh owner must verify the original plaintext digest",
    ).toBe(true);
    await keys.remove(keyRef);
  } finally {
    key.fill(0);
    keys.destroy();
    await raw.remove([candidate, staging]);
  }
  expect(await raw.head(candidate)).toBeNull();
});

const refused = "Protected session artifact unavailable";
function scopeOf(bytes: Uint8Array): SessionArtifactScope {
  return {
    organizationId: randomUUID(),
    sessionId: randomUUID(),
    transferId: randomUUID(),
    sizeBytes: bytes.byteLength,
    sha256: digest(bytes),
  };
}
function hostAad(scope: SessionArtifactScope) {
  return JSON.stringify([
    "ocw-session-artifact",
    1,
    "aes-256-gcm",
    scope.organizationId,
    scope.sessionId,
    scope.transferId,
    scope.sizeBytes,
    scope.sha256,
  ]);
}

async function attempt() {
  const payload = randomBytes(1024);
  const scope = scopeOf(payload);
  const keys = fixtureArtifactKeys();
  const open = () =>
    createSessionArtifactStorage(fixture.env, fixture.secrets, {
      mode: "encrypted_only",
      maxBytes: payload.byteLength,
      keys,
    })!;
  const owner = open();
  const stage = await owner.prepare(scope);
  const stagedKey = `session-artifacts/staging/${stage.id}`;
  const candidates: SessionArtifactCandidate[] = [];
  const reserve = async (candidate: SessionArtifactCandidate) => {
    candidates.push(candidate);
  };
  const raw = fixture.objects();
  const cleanup = async () => {
    try {
      for (const record of [...candidates, stage]) await owner.remove(record);
    } finally {
      keys.destroy();
    }
  };
  return { payload, scope, owner, open, keys, stage, stagedKey, raw, reserve, candidates, cleanup };
}

it("keeps the frozen bytes after a still-valid signed PUT replaces staging", async () => {
  const { payload, scope, owner, open, stage, stagedKey, raw, reserve, candidates, cleanup } =
    await attempt();
  let replay: () => Promise<number> = async () => 0;
  let wiped: Buffer | undefined;
  try {
    expect("presignGet" in owner).toBe(false);
    await owner.issue(scope, stage, 120, async (upload, key) => {
      const body = encryptArtifact(key, hostAad(scope), payload);
      const replacement = encryptArtifact(key, hostAad(scope), randomBytes(payload.length));
      expect(body.subarray(1, 13).equals(replacement.subarray(1, 13))).toBe(false);
      expect(upload.headers).toEqual({ "content-length": String(body.length), "content-type": type });
      expect(new URL(upload.url).searchParams.get("X-Amz-Expires")).toBe("120");
      const persisted = JSON.stringify(stage);
      expect(
        [
          scope.organizationId,
          scope.transferId,
          scope.sessionId,
          scope.sha256,
          key.toString("base64"),
          upload.url,
        ].some((value) => persisted.includes(value)),
      ).toBe(false);
      expect(decodeURIComponent(upload.url).includes(key.toString("base64"))).toBe(false);
      expect(await fixture.put(upload.url, body, type)).toBe(200);
      replay = () => fixture.put(upload.url, replacement, type);
      wiped = key;
    });
    expect(wiped?.every((value) => value === 0)).toBe(true);
    const candidate = await owner.freeze(scope, stage, reserve);
    expect(candidates.length).toBe(1);
    expect(candidate.id === stage.id).toBe(false);
    const path = `session-artifacts/candidate/${candidate.id}`;
    const original = await raw.rangeGet(path, payload.length + 30);
    expect(Buffer.from(original).includes(payload.subarray(0, 32))).toBe(false);
    expect(await replay()).toBe(200);
    expect(digest(await raw.rangeGet(stagedKey, payload.length + 30)) === digest(original)).toBe(false);
    expect(digest(await open().read(scope, candidate)) === scope.sha256).toBe(true);
    expect(digest(await open().readRange(scope, candidate, 7, 33)) === digest(payload.subarray(7, 40))).toBe(
      true,
    );
    await expect(owner.freeze(scope, stage, reserve)).rejects.toThrow(refused);
    expect(candidates.length).toBe(2);
    expect(candidates[1]!.id === candidate.id).toBe(false);
    expect(await raw.head(`session-artifacts/candidate/${candidates[1]!.id}`)).toBeNull();
    await owner.remove(stage);
    expect(digest(await open().read(scope, candidate)) === scope.sha256).toBe(true);
    await owner.remove(candidate);
    expect(await raw.head(path)).toBeNull();
    await expect(open().read(scope, candidate)).rejects.toThrow(refused);
  } finally {
    await cleanup();
  }
});

it("pins host trust, length and media type and never puts a customer key on the proxy", async () => {
  const { payload, scope, owner, stage, stagedKey, raw, cleanup } = await attempt();
  try {
    await owner.issue(scope, stage, 60, async (upload, key) => {
      const body = encryptArtifact(key, hostAad(scope), payload);
      const before = fixture.counts.puts;
      await expect(fixture.put(upload.url, body, type, false)).rejects.toThrow("Protected upload failed");
      expect(fixture.counts.puts).toBe(before);
      expect(await fixture.put(upload.url, body, "text/plain")).toBe(403);
      expect(await fixture.put(upload.url, body.subarray(1), type)).toBe(403);
      expect(await raw.head(stagedKey)).toBeNull();
      expect(await fixture.put(upload.url, body, type)).toBe(200);
      expect(fixture.counts.refused).toBe(0);
    });
  } finally {
    await cleanup();
  }
});

it("rejects tampering, even outside the requested range, before any byte is returned", async () => {
  const { payload, scope, owner, stage, raw, reserve, cleanup } = await attempt();
  try {
    await owner.issue(scope, stage, 60, async (upload, key) => {
      expect(await fixture.put(upload.url, encryptArtifact(key, hostAad(scope), payload), type)).toBe(200);
    });
    const candidate = await owner.freeze(scope, stage, reserve);
    const path = `session-artifacts/candidate/${candidate.id}`;
    const original = Buffer.from(await raw.rangeGet(path, payload.length + 30));
    const flip = (offset: number) => {
      const changed = Buffer.from(original);
      changed[offset] = changed[offset]! ^ 1;
      return changed;
    };
    for (const bytes of [
      flip(0),
      flip(1),
      flip(29),
      flip(original.length - 1),
      original.subarray(1),
      Buffer.concat([original, Buffer.of(0)]),
    ]) {
      await raw.put(path, bytes, type);
      await expect(owner.read(scope, candidate)).rejects.toThrow(refused);
      await expect(owner.readRange(scope, candidate, 0, 1)).rejects.toThrow(refused);
    }
  } finally {
    await cleanup();
  }
});

it("binds owner reads and issuance to the exact attempt and current key", async () => {
  const { payload, scope, owner, stage, keys, reserve, cleanup } = await attempt();
  let calls = 0;
  const unexpected = async () => {
    calls++;
  };
  try {
    for (const ttl of [0, -1, 301, 1.5])
      await expect(owner.issue(scope, stage, ttl, unexpected)).rejects.toThrow(refused);
    await expect(owner.prepare({ ...scope, sizeBytes: scope.sizeBytes + 1 })).rejects.toThrow(refused);
    await owner.issue(scope, stage, 60, async (upload, key) => {
      const bytes = encryptArtifact(key, hostAad(scope), payload);
      expect(await fixture.put(upload.url, bytes, type)).toBe(200);
    });
    const candidate = await owner.freeze(scope, stage, reserve);
    for (const altered of [
      { organizationId: randomUUID() },
      { sessionId: randomUUID() },
      { transferId: randomUUID() },
      { sizeBytes: scope.sizeBytes - 1 },
      { sha256: digest(randomBytes(8)) },
    ]) {
      await expect(owner.issue({ ...scope, ...altered }, stage, 60, unexpected)).rejects.toThrow(refused);
      await expect(owner.read({ ...scope, ...altered }, candidate)).rejects.toThrow(refused);
    }
    await expect(owner.issue(scope, { ...stage, id: randomUUID() }, 60, unexpected)).rejects.toThrow(refused);
    await expect(owner.read(scope, { ...candidate, keyRef: randomUUID() })).rejects.toThrow(refused);
    await expect(owner.read(scope, { ...candidate, stagingId: randomUUID() })).rejects.toThrow(refused);
    for (const [offset, length] of [
      [0, 0],
      [-1, 1],
      [scope.sizeBytes, 1],
      [0.5, 1],
      [0, Number.MAX_SAFE_INTEGER],
    ] as const)
      await expect(owner.readRange(scope, candidate, offset, length)).rejects.toThrow(refused);
    keys.rotate();
    await expect(owner.read(scope, candidate)).rejects.toThrow(refused);
    await keys.remove(stage.keyRef);
    await expect(owner.read(scope, candidate)).rejects.toThrow(refused);
    expect(calls).toBe(0);
  } finally {
    await cleanup();
  }
});

it("isolates retries, retains a reservation on failure and does not leak request details", async () => {
  const { owner, stage, keys, scope, payload, raw, reserve, cleanup } = await attempt();
  const retry = await owner.prepare(scope);
  try {
    expect(stage.id === retry.id || stage.keyRef === retry.keyRef).toBe(false);
    const material = new Set<string>();
    for (const record of [stage, retry]) {
      await owner.issue(scope, record, 60, async (upload, key) => {
        material.add(digest(key));
        const bytes = encryptArtifact(key, hostAad(scope), payload);
        expect(await fixture.put(upload.url, bytes, type)).toBe(200);
      });
    }
    expect(material.size).toBe(2);
    let destination: string | undefined;
    await expect(
      owner.freeze(scope, stage, async (candidate) => {
        destination = `session-artifacts/candidate/${candidate.id}`;
        throw Error("Synthetic owner unavailable");
      }),
    ).rejects.toThrow(/^Protected session artifact unavailable$/);
    expect(Boolean(destination)).toBe(true);
    expect(await raw.head(destination!)).toBeNull();
    const removed = await owner.freeze(scope, retry, reserve);
    await owner.remove(removed);
    await expect(
      owner.issue(scope, stage, 60, async () => {
        throw Error("Synthetic host refused the instruction");
      }),
    ).rejects.toThrow(/^Protected session artifact unavailable$/);
  } finally {
    await owner.remove(retry);
    await keys.remove(retry.keyRef);
    await cleanup();
  }
});
