import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { releaseLayout } from "./release-proof";
import { appImage, manual } from "./testing-linux-release";

const scripts = new URL("../../scripts/", import.meta.url);
const gate = () => import(new URL("release-gate.mjs", scripts).href);
const repository = "VictorMinemu/open-collaborative-ai-workspace";
const version = "2.4.1";
const run = { tag: "v2.4.1", revision: "1".repeat(40), workflow: "2".repeat(40), run: "43", attempt: "3" };
const target = { ...run, platform: "win32", arch: "x64" };
const ref = "refs/tags/v2.4.1";
const workflow = `${repository}/.github/workflows/release.yml@${ref}`;
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const denied = "Desktop release refused";
const roots: string[] = [];
function directory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-private-release-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("../../scripts/release-roles.mjs");
  vi.doUnmock("../../scripts/installed-upgrade.mjs");
  vi.doUnmock("../../scripts/package-security.mjs");
  vi.doUnmock("../../scripts/windows-release.mjs");
  vi.doUnmock("../../scripts/runtime-inputs.mjs");
  vi.doUnmock("./release-proof");
  vi.doUnmock("./windows-publisher");
  vi.doUnmock("./mac-swap");
  vi.doUnmock("node:path");
  vi.doUnmock("node:url");
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function keypair() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  return {
    publicKey: der.toString("base64url"),
    keyId: sha256(der),
    sign: (bytes: Buffer) => sign(null, bytes, pair.privateKey).toString("base64url"),
  };
}

type Message = {
  schema: number;
  id: string;
  issuedAt: number;
  expiresAt: number;
  principal: object;
  operation: string;
  payload: unknown;
};
type Respond = (message: Message) => unknown;

// This isolated peer has its own view of the workflow and approved bytes.
// Neither the gate nor the ledger gets the signing key.
function protectedPeer(role: string, expected: object, respond: Respond, grant: object = {}) {
  const key = keypair();
  const seen = new Set<string>();
  const calls: Message[] = [];
  let active = true;
  const channel = {
    role,
    publicKey: key.publicKey,
    async exchange(bytes: Buffer, signal: AbortSignal) {
      const request: Message = JSON.parse(bytes.toString("utf8"));
      if (
        signal.aborted ||
        !active ||
        seen.has(request.id) ||
        request.schema !== 1 ||
        !/^[a-f0-9]{64}$/.test(request.id) ||
        request.issuedAt > Date.now() ||
        request.expiresAt <= Date.now() ||
        !isDeepStrictEqual(request.principal, expected)
      )
        throw Error("private runner diagnostic");
      seen.add(request.id);
      calls.push(request);
      const value =
        request.operation === "authorize"
          ? { expiresAt: Date.now() + 60_000, ...grant }
          : await respond(request);
      const receipt = { request: sha256(bytes), issuedAt: Date.now(), expiresAt: Date.now() + 5000, value };
      const signature = key.sign(Buffer.from(`ocw/release-provider/v1\0${JSON.stringify(receipt)}`));
      return Buffer.from(JSON.stringify({ ...receipt, signature }));
    },
  };
  return {
    channel,
    calls,
    revoke: () => {
      active = false;
    },
  };
}

function fixture() {
  const root = directory();
  const release = join(root, "release");
  mkdirSync(join(release, "win-unpacked/resources"), { recursive: true });
  writeFileSync(join(root, "archive"), "node");
  const key = keypair();
  const now = Date.now();
  const policy = { keyId: key.keyId, issuedAt: now - 1000, expiresAt: now + 120_000 };
  const trust = {
    keys: [
      {
        role: "desktop-release",
        keyId: key.keyId,
        publicKey: key.publicKey,
        targets: ["win32-x64", "linux-x64", "darwin-arm64"],
        fromVersion: "2.0.0",
        throughVersion: "2.9.9",
        notBefore: now - 2000,
        expiresAt: now + 240_000,
      },
    ],
    revoked: [],
  };
  const resource = Buffer.from(
    JSON.stringify({
      schema: 1,
      platform: "win32",
      arch: "x64",
      application: sha256("application"),
      node: sha256("node"),
      license: sha256("license"),
      daemon: sha256("daemon"),
      checkout: sha256("checkout"),
      folders: sha256("folders"),
      files: 1,
      tree: sha256("tree"),
    }),
  );
  const layout = releaseLayout(version, "win32");
  const files = layout.names.map((name) => {
    const bytes = name.endsWith(".resources.json")
      ? resource
      : name === layout.primary
        ? Buffer.alloc(275_000, 1)
        : Buffer.from(name);
    writeFileSync(join(release, name), bytes);
    return { name, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
  });
  const first = files[0]!;
  const feed = join(release, "latest.yml");
  writeFileSync(
    feed,
    JSON.stringify({
      version,
      files: [{ url: first.name, sha512: first.sha512, size: first.size }],
      path: first.name,
      sha512: first.sha512,
    }),
  );
  const manifest = {
    schema: 1,
    product: "dev.ocw.desktop",
    channel: "stable",
    algorithm: "Ed25519",
    keyId: key.keyId,
    platform: "win32",
    arch: "x64",
    version,
    issuedAt: policy.issuedAt,
    expiresAt: policy.expiresAt,
    files,
  };
  const purpose = "ocw/desktop-release/v1";
  const digest = createHash("sha512")
    .update(purpose)
    .update("\0")
    .update(JSON.stringify(manifest))
    .digest("base64url");
  const approved = { purpose, keyId: key.keyId, digest };
  const seal = vi.fn(() => key.sign(Buffer.from(digest, "base64url")));
  const peer = protectedPeer(
    "signer",
    {
      repository,
      workflow,
      ref,
      role: "signer",
      job: "seal",
      environment: "desktop-release-signing",
      binding: target,
    },
    ({ operation, payload }) => {
      if (operation === "manifestPolicy") return policy;
      if (operation === "nativePublisher" && isDeepStrictEqual(payload, { keyId: policy.keyId })) return true;
      if (operation === "signDigest" && isDeepStrictEqual(payload, approved) && !seal.mock.calls.length)
        return seal();
      throw Error("unapproved digest");
    },
  );
  const peers = [peer.channel];
  const env: Record<string, string> = {
    TAG: run.tag,
    OCW_RELEASE_REVISION: run.revision,
    GITHUB_WORKFLOW_SHA: run.workflow,
    GITHUB_SHA: run.revision,
    GITHUB_RUN_ID: run.run,
    GITHUB_RUN_ATTEMPT: run.attempt,
    GITHUB_REPOSITORY: repository,
    GITHUB_REF_PROTECTED: "true",
    GITHUB_REF: ref,
    GITHUB_REF_TYPE: "tag",
    GITHUB_WORKFLOW_REF: workflow,
    GITHUB_JOB: "seal",
    GITHUB_EVENT_NAME: "push",
    OCW_RELEASE_TARGET: "win32",
    OCW_RELEASE_BUILD: "1",
    OCW_NODE_ARCHIVES: root,
  };
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "win32" }, arch: { value: "x64" }, env: { value: env } }),
  );
  vi.doMock("node:url", async () => ({
    ...(await vi.importActual<typeof import("node:url")>("node:url")),
    fileURLToPath: (url: URL | string) =>
      String(url).includes("/scripts/release-gate.mjs")
        ? join(root, "scripts/release-gate.mjs")
        : fileURLToPath(url),
  }));
  vi.doMock("node:path", async () => {
    const path = await vi.importActual<typeof import("node:path")>("node:path");
    return { ...path, resolve: (...args: string[]) => path.resolve(root, ...args) };
  });
  vi.doMock("./mac-swap", () => ({ approvedMacTeam: () => "TESTTEAM01" }));
  vi.doMock("./release-proof", async () => ({
    ...(await vi.importActual<typeof import("./release-proof")>("./release-proof")),
    PRODUCTION_RELEASE_TRUST: trust,
  }));
  vi.doMock("../../scripts/release-roles.mjs", async () => {
    const actual = await vi.importActual<{ selectReviewedPeer: (list: unknown[], role: string) => unknown }>(
      "../../scripts/release-roles.mjs",
    );
    return {
      ...actual,
      selectReviewedPeer: (_list: unknown[], role: string) => actual.selectReviewedPeer(peers, role),
    };
  });
  vi.doMock("./windows-publisher", async () => ({
    ...(await vi.importActual<typeof import("./windows-publisher")>("./windows-publisher")),
    PRODUCTION_WINDOWS_PUBLISHER: { name: "Synthetic", certificateSha256: sha256("synthetic") },
  }));
  vi.doMock("../../scripts/windows-release.mjs", () => ({ inspectWindowsPackage: vi.fn() }));
  vi.doMock("../../scripts/runtime-inputs.mjs", () => ({
    runtimeInput: () => ({
      archive: "archive",
      archiveSha256: sha256("node"),
      archiveBytes: 4,
      executableSha256: sha256("node"),
      licenseSha256: sha256("license"),
    }),
  }));
  vi.doMock("../../scripts/package-security.mjs", () => ({
    checkResourceCopy: vi.fn(),
    inspectPackage: async () => ({
      version,
      releaseBuild: true,
      sha256: sha256("archive"),
      executableSha256: sha256("exe"),
      manifest: resource,
    }),
  }));
  return { root, release, feed, env, peers, peer, approved, seal, key, trust, policy, resource };
}

it("seals the independent digest once through prepareRelease and sealRelease", async () => {
  const { feed, peer, seal } = fixture();
  const { prepareRelease, sealRelease } = await gate();
  const permit = await prepareRelease(version);
  await sealRelease(permit);
  expect(readFileSync(feed, "utf8")).toContain("ocwReleaseProof");
  expect(peer.calls.map((row) => row.operation)).toEqual(["authorize", "manifestPolicy", "signDigest"]);
  expect(seal).toHaveBeenCalledOnce();
  await expect(sealRelease(permit)).rejects.toThrow(denied);
});

it("limits the signer to the approved target and requires independent approval for the exact digest", async () => {
  const { seal, approved, env } = fixture();
  const { approvedReleaseProvider } = await gate();
  const signer = await approvedReleaseProvider("signer", target);
  expect(Object.keys(signer).sort()).toEqual(["manifestPolicy", "signDigest"]);
  expect(Object.isFrozen(signer)).toBe(true);
  await signer.manifestPolicy(target);
  await expect(signer.signDigest({ ...target, attempt: "4" }, approved)).rejects.toThrow(denied);
  await expect(
    signer.signDigest(target, { ...approved, digest: Buffer.alloc(64).toString("base64url") }),
  ).rejects.toThrow(denied);
  env.GITHUB_JOB = "publish";
  await expect(approvedReleaseProvider("signer", target)).rejects.toThrow(denied);
  expect(seal).not.toHaveBeenCalled();
});

it("rejects ambiguous peers, changed workflow identity and authority loss before signing", async () => {
  const { peer, peers, env, seal } = fixture();
  const { prepareRelease, sealRelease } = await gate();
  peers.push(peer.channel);
  await expect(prepareRelease(version)).rejects.toThrow();
  peers.pop();
  const permit = await prepareRelease(version);
  env.GITHUB_WORKFLOW_SHA = "5".repeat(40);
  await expect(sealRelease(permit)).rejects.toThrow(denied);
  env.GITHUB_WORKFLOW_SHA = run.workflow;
  await expect(sealRelease(permit)).rejects.toThrow(denied);
  const replacement = await prepareRelease(version);
  peer.revoke();
  await expect(sealRelease(replacement)).rejects.toThrow();
  expect(seal).not.toHaveBeenCalled();
});

it("refuses a changed target and a file swapped while the peer signs", async () => {
  const { peer, release, seal, feed } = fixture();
  const { prepareRelease, sealRelease, approvedReleaseProvider } = await gate();
  await expect(approvedReleaseProvider("signer", { ...target, arch: "arm64" })).rejects.toThrow(denied);
  const original = readFileSync(feed);
  const permit = await prepareRelease(version);
  const exchange = peer.channel.exchange;
  peer.channel.exchange = async (bytes, signal) => {
    const reply = await exchange(bytes, signal);
    writeFileSync(join(release, releaseLayout(version, "win32").primary), "changed");
    return reply;
  };
  await expect(sealRelease(permit)).rejects.toThrow();
  expect(seal).toHaveBeenCalledOnce();
  expect(readFileSync(feed)).toEqual(original);
});

it("refuses stale, mismatched, tampered or oversized replies and redacts peer errors", async () => {
  const { peer } = fixture();
  const { approvedReleaseProvider } = await gate();
  const exchange = peer.channel.exchange;
  const signer = await approvedReleaseProvider("signer", target);
  const old = await exchange(
    Buffer.from(JSON.stringify({ ...peer.calls[0], id: "5".repeat(64) })),
    new AbortController().signal,
  );
  const tampered = Buffer.from(old.toString("utf8").replace(/"signature":"./, '"signature":"!'));
  for (const bytes of [old, tampered, Buffer.from("private detail"), Buffer.alloc(600_000)]) {
    peer.channel.exchange = async () => bytes;
    await expect(signer.manifestPolicy(target)).rejects.toThrow(denied);
  }
});

it("times out an unresponsive peer and rejects expired authorization", async () => {
  const { peer } = fixture();
  const { approvedReleaseProvider } = await gate();
  vi.useFakeTimers();
  const signer = await approvedReleaseProvider("signer", target);
  peer.channel.exchange = () => new Promise(() => {});
  const result = expect(signer.manifestPolicy(target)).rejects.toThrow(denied);
  await vi.advanceTimersByTimeAsync(31_000);
  await result;
  vi.advanceTimersByTime(31_000);
  await expect(signer.manifestPolicy(target)).rejects.toThrow(denied);
});

type Fixture = ReturnType<typeof fixture>;

function delivery(root: string, platform: string, publisher: string) {
  const binding = { ...run, platform, arch: releaseLayout(version, platform).arch };
  const bytes = new Map(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [entry.name, readFileSync(join(root, entry.name))]),
  );
  const files = [...bytes.keys()].sort().map((name) => {
    const file = bytes.get(name)!;
    return { name, size: file.length, sha512: createHash("sha512").update(file).digest("base64") };
  });
  const review = { ...binding, files, archive: sha256("archive"), executable: sha256("exe"), publisher };
  return { binding, review, bytes, transfer: sha256(JSON.stringify(review)) };
}

async function sealed(f: Fixture) {
  const { prepareRelease, sealRelease } = await gate();
  await sealRelease(await prepareRelease(version));
  return delivery(f.release, "win32", sha256("synthetic"));
}

async function companion(f: Fixture, platform: "linux" | "darwin") {
  const release = directory();
  const { produceRelease } = await import(new URL("release-proof.mjs", scripts).href);
  const layout = releaseLayout(version, platform);
  const resource = {
    ...JSON.parse(f.resource.toString()),
    platform,
    arch: layout.arch,
    folders: sha256("folders"),
  };
  const files = layout.names.map((url) => {
    const bytes = url.endsWith(".resources.json")
      ? Buffer.from(JSON.stringify(resource))
      : url.endsWith(".AppImage")
        ? appImage()
        : url.endsWith(".deb")
          ? manual("amd64", version)
          : Buffer.from(url);
    writeFileSync(join(release, url), bytes);
    return { url, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
  });
  const channel = platform === "darwin" ? "latest-mac.yml" : "latest-linux.yml";
  writeFileSync(
    join(release, channel),
    JSON.stringify({ version, files: files.slice(0, 2), path: layout.primary, sha512: files[0]!.sha512 }),
  );
  const result = await produceRelease(
    { release, platform, arch: layout.arch, version, ...f.policy, trust: f.trust },
    async ({ digest }: { digest: string }) => f.key.sign(Buffer.from(digest, "base64url")),
  );
  writeFileSync(join(release, channel), result.yaml);
  for (const row of result.signatures ?? []) writeFileSync(join(release, row.name), row.text);
  return delivery(release, platform, platform === "darwin" ? sha256("TESTTEAM01") : f.key.keyId);
}

type Delivery = ReturnType<typeof delivery>;
function storage(f: Fixture, expected: Delivery) {
  const staged = new Map<string, Buffer>();
  let committed = false;
  const peer = protectedPeer(
    "store",
    {
      repository,
      workflow,
      ref,
      role: "store",
      job: "seal",
      environment: "desktop-release-signing",
      binding: target,
    },
    ({ operation, payload }) => {
      if (committed) throw Error("duplicate");
      if (operation === "store.begin" && isDeepStrictEqual(payload, expected.review))
        return { transfer: expected.transfer, review: expected.review };
      const { transfer, name, offset, data } = payload as {
        transfer: string;
        name: string;
        offset: number;
        data: string;
      };
      if (transfer !== expected.transfer) throw Error("not approved");
      if (operation === "store.chunk" && expected.bytes.has(name)) {
        const prefix = staged.get(name) ?? Buffer.alloc(0);
        if (prefix.length !== offset) throw Error("order");
        staged.set(name, Buffer.concat([prefix, Buffer.from(data, "base64")]));
        return true;
      }
      if (operation === "store.commit" && isDeepStrictEqual(staged, expected.bytes)) {
        committed = true;
        return expected.review;
      }
      throw Error("incomplete transfer");
    },
  );
  f.peers.push(peer.channel);
  return peer;
}

function readerFor(
  deliveries: Delivery[],
  state = { immutable: true, interrupt: false, corrupt: false },
): Respond {
  return ({ operation, payload }) => {
    if (operation === "immutablePublication") return state.immutable;
    if (operation === "receive.begin") {
      const row = deliveries.find((item) => isDeepStrictEqual(item.binding, payload));
      if (row) return { transfer: row.transfer, review: row.review };
    }
    const { transfer, name, offset, size } = payload as {
      transfer: string;
      name: string;
      offset: number;
      size: number;
    };
    const row = deliveries.find((item) => item.transfer === transfer);
    if (!row || state.interrupt) throw Error("no delivery");
    if (operation === "receive.chunk")
      return state.corrupt
        ? Buffer.alloc(size).toString("base64")
        : row.bytes
            .get(name)!
            .subarray(offset, offset + size)
            .toString("base64");
    if (operation === "receive.finish") return row.review;
    throw Error("wrong scope");
  };
}

function publication(f: Fixture, deliveries: Delivery[]) {
  f.env.GITHUB_JOB = "publish";
  const state = { immutable: true, interrupt: false, corrupt: false };
  const peer = protectedPeer(
    "receive",
    {
      repository,
      workflow,
      ref,
      role: "receive",
      job: "publish",
      environment: "desktop-release-publication",
      binding: run,
    },
    readerFor(deliveries, state),
  );
  f.peers.push(peer.channel);
  return { peer, state };
}

it("stages one exact immutable object in bounded frames and refuses a second commit", async () => {
  const f = fixture();
  const expected = await sealed(f);
  const peer = storage(f, expected);
  const { runReleaseGate } = await gate();
  await runReleaseGate("--stage");
  const events = peer.calls.map((request) => request.operation);
  expect(events.filter((op) => op === "store.chunk").length).toBeGreaterThan(expected.bytes.size);
  expect(events.at(-1)).toBe("store.commit");
  expect(JSON.stringify(peer.calls)).not.toContain(f.root);
  await expect(runReleaseGate("--stage")).rejects.toThrow(denied);
  expect(peer.calls.filter((row) => row.operation === "store.commit")).toHaveLength(1);
});

it("rejects conflicting writer claims, mixed attempts, partial uploads and reauthorization loss", async () => {
  const f = fixture();
  const expected = await sealed(f);
  const peer = storage(f, expected);
  const { approvedReleaseProvider, runReleaseGate } = await gate();
  const sender = await approvedReleaseProvider("store", target);
  expect(Object.keys(sender)).toEqual(["store"]);
  const root = directory();
  for (const [name, bytes] of expected.bytes) writeFileSync(join(root, name), bytes);
  await expect(sender.store(target, root, { ...expected.review, attempt: "4" })).rejects.toThrow(denied);
  const conflicting = await approvedReleaseProvider("store", target);
  await expect(
    conflicting.store(target, root, { ...expected.review, archive: sha256("different") }),
  ).rejects.toThrow(denied);
  expect(peer.calls.filter((row) => row.operation === "store.begin")).toHaveLength(1);
  const exchange = peer.channel.exchange;
  peer.channel.exchange = async (bytes, signal) => {
    const result = await exchange(bytes, signal);
    if (JSON.parse(bytes.toString()).operation === "store.chunk") peer.revoke();
    return result;
  };
  await expect(runReleaseGate("--stage")).rejects.toThrow(denied);
  expect(peer.calls.some((call) => call.operation === "store.commit")).toBe(false);
});

it("collects all three approved inventories and rechecks every downloaded draft file", async () => {
  const f = fixture();
  const deliveries = [await sealed(f), await companion(f, "darwin"), await companion(f, "linux")];
  const { peer } = publication(f, deliveries);
  const { runReleaseGate, approvedReleaseProvider } = await gate();
  expect(Object.keys(await approvedReleaseProvider("receive", run)).sort()).toEqual([
    "immutablePublication",
    "receive",
  ]);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runReleaseGate("--collect");
    expect(stdout).toHaveBeenCalledOnce();
  } finally {
    stdout.mockRestore();
  }
  const out = join(f.root, "out");
  const draft = join(f.root, "received");
  expect(readdirSync(out)).toHaveLength(16);
  cpSync(out, draft, { recursive: true });
  mkdirSync(join(f.root, "source/scripts"), { recursive: true });
  for (const [source, name] of [
    ["source/scripts", "install.sh"],
    ["out", "SHA256SUMS"],
  ] as const)
    for (const root of [join(f.root, source), draft]) writeFileSync(join(root, name), "approved");
  await runReleaseGate("--verify-draft");
  for (const name of ["latest.yml", "install.sh", "SHA256SUMS", "extra"]) {
    const path = join(draft, name);
    const original = name === "extra" ? null : readFileSync(path);
    writeFileSync(path, "changed");
    await expect(runReleaseGate("--verify-draft")).rejects.toThrow();
    if (original) writeFileSync(path, original);
  }
  expect(JSON.stringify(peer.calls)).not.toContain(f.root);
});

it("never accepts a mutable, incomplete, interrupted, changed or substituted delivery", async () => {
  const f = fixture();
  const row = await sealed(f);
  const { state, peer } = publication(f, [row]);
  const { approvedReleaseProvider, runReleaseGate } = await gate();
  const reader = await approvedReleaseProvider("receive", run);
  state.immutable = false;
  await expect(runReleaseGate("--collect")).rejects.toThrow(denied);
  expect(peer.calls.some((row) => row.operation === "receive.begin")).toBe(false);
  state.immutable = true;
  await expect(runReleaseGate("--collect")).rejects.toThrow(denied);
  await expect(reader.receive({ ...target, attempt: "2" }, directory())).rejects.toThrow(denied);
  for (const flag of ["interrupt", "corrupt"] as const) {
    state[flag] = true;
    await expect(reader.receive(target, directory())).rejects.toThrow(denied);
    state[flag] = false;
  }
  row.review.attempt = "2";
  await expect(reader.receive(target, directory())).rejects.toThrow(denied);
  row.review.attempt = run.attempt;
  const chunks = peer.calls.filter((row) => row.operation === "receive.chunk").length;
  row.review.files[0]!.name = "../unapproved";
  await expect(reader.receive(target, directory())).rejects.toThrow(denied);
  expect(peer.calls.filter((row) => row.operation === "receive.chunk")).toHaveLength(chunks);
});

it("binds the private native publisher to the exact live permit and retires it on abort, failure and seal", async () => {
  const f = fixture();
  const { prepareRelease, abortRelease, sealRelease } = await gate();
  const { nativePublisherFor, withNativePackage, nativePackageFor } = await import(
    new URL("release-provider.mjs", scripts).href
  );
  const path = join(f.root, "signtool.exe");
  const timestamp = "https://timestamp.example.test/";
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ocw-windows-sign-")));
  roots.push(scratch);
  const file = join(scratch, "ocw-control.exe");
  writeFileSync(file, "unsigned fixture");
  writeFileSync(path, "pinned");
  const args = Object.freeze([
    "sign",
    "/fd",
    "sha256",
    "/tr",
    timestamp,
    "/td",
    "sha256",
    "/n",
    "Synthetic",
    file,
  ]);
  const sign = vi.fn(() => true);
  const profile = { platform: "win32", arch: "x64", version };
  Object.assign(f.peer.channel, {
    nativePolicy: { path, sha256: sha256("pinned"), timestamp },
    nativePublisher: (binding: object, keyId: string) => {
      expect(binding).toEqual(target);
      expect(keyId).toBe(f.policy.keyId);
      return { keyId, sign };
    },
  });
  const first = await prepareRelease(version);
  await expect(nativePublisherFor({ ...first })).rejects.toThrow(denied);
  expect(() => nativePackageFor(profile)).toThrow(denied);
  const publisher = await withNativePackage(first, async () => {
    const { publisher } = nativePackageFor(profile);
    expect(publisher.sign(path, args)).toBe(true);
    abortRelease(first);
    expect(() => publisher.sign(path, args)).toThrow(denied);
    return publisher;
  });
  expect(() => publisher.sign(path, args)).toThrow(denied);
  await expect(sealRelease(first)).rejects.toThrow(denied);
  const raw = await prepareRelease(version);
  const outside = await nativePublisherFor(raw);
  expect(() => outside.sign(path, args)).toThrow(denied);
  await expect(sealRelease(raw)).rejects.toThrow(denied);
  const altered = await prepareRelease(version);
  await expect(
    withNativePackage(altered, async () => {
      nativePackageFor(profile).publisher.sign(path, Object.freeze([...args, "extra"]));
    }),
  ).rejects.toThrow(denied);
  await expect(sealRelease(altered)).rejects.toThrow(denied);
  expect(sign).toHaveBeenCalledExactlyOnceWith(path, args);
  const failed = await prepareRelease(version);
  sign.mockImplementationOnce(() => {
    throw Error("private machine");
  });
  await expect(
    withNativePackage(failed, async () => {
      nativePackageFor(profile).publisher.sign(path, args);
    }),
  ).rejects.toThrow(denied);
  await expect(sealRelease(failed)).rejects.toThrow(denied);
  const last = await prepareRelease(version);
  const original = await withNativePackage(last, async () => {
    const { publisher } = nativePackageFor(profile);
    await sealRelease(last);
    expect(() => publisher.sign(path, args)).toThrow(denied);
    return publisher;
  });
  expect(() => original.sign(path, args)).toThrow(denied);
  await expect(nativePublisherFor(last)).rejects.toThrow(denied);
  expect(sign).toHaveBeenCalledTimes(2);
});

const releaseId = "57";
const release = { ...run, releaseId };
const context = { ...target, releaseId };
const workZone = "work-zone-signed-acceptance";
const cases = [
  ["signer", "seal", "desktop-release-signing", target, ["manifestPolicy", "signDigest"]],
  ["store", "seal", "desktop-release-signing", target, ["store"]],
  ["receive", "publish", "desktop-release-publication", run, ["immutablePublication", "receive"]],
  [
    "installed",
    "installed",
    "desktop-installed-observation",
    context,
    ["canonical", "isolatedRunner", "receive", "record", "signedPredecessor"],
  ],
  [
    "review",
    "qualification",
    "desktop-release-review",
    release,
    ["authenticatedRecord", "canonical", "receive", "signedPredecessor"],
  ],
  [
    workZone,
    workZone,
    workZone,
    context,
    ["authenticatedRecord", "canonical", "record", "signedPredecessor", "withInstallation"],
  ],
] as const;
type Role = (typeof cases)[number][0];
function selectJob(f: Fixture, role: Role) {
  const [, job, environment, binding] = cases.find((row) => row[0] === role)!;
  Object.assign(f.env, {
    GITHUB_JOB: job,
    OCW_RELEASE_ID: releaseId,
    AVAILABLE: "true",
    QUALIFIED: "success",
    INSTALLED: "success",
    OBSERVED: "success",
  });
  if (role === workZone) {
    delete f.env.OCW_RELEASE_BUILD;
    f.env.OCW_WORK_ZONE_SIGNED_ACCEPTANCE = "1";
  }
  return { repository, workflow, ref, role, job, environment, binding };
}

function observed(row: Delivery) {
  const { binding, bytes, review } = row;
  const { platform, arch } = binding;
  const format = platform === "win32" ? "nsis-user" : platform === "darwin" ? "mac-app" : "appimage";
  const channel = [...bytes.keys()].find((name) => name.endsWith(".yml"))!;
  const successor = {
    version,
    revision: run.revision,
    publisher: review.publisher,
    feed: sha256(bytes.get(channel)!),
    payload: createHash("sha512")
      .update(bytes.get(releaseLayout(version, platform).primary)!)
      .digest("hex"),
    archive: review.archive,
    executable: review.executable,
  };
  const predecessor = {
    ...successor,
    version: "2.4.0",
    revision: "4".repeat(40),
    feed: sha256("old"),
    payload: "4".repeat(128),
    archive: sha256("old-archive"),
  };
  const inputs = { platform, arch, format, predecessor, successor };
  const transition = { ...binding, releaseId, inputs: sha256(JSON.stringify(inputs)) };
  const observations = {
    upgrade: sha256(`u${platform}`),
    recovery: sha256(`r${platform}`),
    continuity: sha256(`c${platform}`),
  };
  const record = { ...transition, evidence: sha256(JSON.stringify({ transition, observations })) };
  const canonical = {
    releaseId,
    tag: run.tag,
    revision: run.revision,
    latest: true,
    draft: false,
    prerelease: false,
    immutable: true,
    channel: `https://github.com/${repository}/releases/download/${run.tag}/${channel}`,
    feed: successor.feed,
    payload: successor.payload,
  };
  return { inputs, transition, record, canonical, observations };
}
function observer(f: Fixture, role: "installed" | "review" | typeof workZone, rows: Delivery[]) {
  const principal = selectJob(f, role);
  const approved = rows.map(observed);
  const read = readerFor(rows);
  const state = { reviewed: true, crossed: false, mismatched: false, writes: 0 };
  const peer = protectedPeer(
    role,
    principal,
    (message) => {
      const { operation, payload } = message;
      if (operation.startsWith("receive.")) return read(message);
      const match = approved.find(
        (row) => row.transition.platform === (payload as { platform?: string })?.platform,
      );
      if (operation === "signedPredecessor") return match?.inputs.predecessor;
      if (operation === "canonical") return match?.canonical;
      if (operation === "desktop.read" || operation === "desktop.reviewed") {
        if (!match || !isDeepStrictEqual(payload, match.transition)) throw Error("wrong transition");
        return {
          namespace: state.crossed ? "work-zone" : "desktop",
          reviewed: state.reviewed,
          record: match.record,
          observations: state.mismatched
            ? { ...match.observations, continuity: sha256("different") }
            : match.observations,
        };
      }
      if (operation === "desktop.record" || operation === "work-zone.record") {
        if (++state.writes !== 1) throw Error("duplicate");
        return operation === "desktop.record" ? payload : true;
      }
      if (
        operation === "desktop.runner" ||
        operation.startsWith("desktop.runner.") ||
        operation.startsWith("work-zone.")
      )
        return true;
      throw Error("unsupported");
    },
    { transitions: approved.map((item) => item.transition) },
  );
  f.peers.push(peer.channel);
  return { ...peer, state, ...approved[0]! };
}

it.each(cases)(
  "exposes only the %s operations under the exact protected job",
  async (role, _job, _environment, binding, expected) => {
    const f = fixture();
    const row = await sealed(f);
    if (role === "review")
      observer(f, role, [row, await companion(f, "linux"), await companion(f, "darwin")]);
    else if (role === "installed" || role === workZone) observer(f, role, [row]);
    else if (role === "store") storage(f, row);
    else if (role === "receive") publication(f, [row]);
    const { approvedReleaseProvider } = await gate();
    const client = await approvedReleaseProvider(role, Object.freeze({ ...binding }));
    expect(Object.keys(client).sort()).toEqual(expected);
    expect(Object.isFrozen(client)).toBe(true);
    for (const change of [{ run: "9" }, { attempt: "9" }, { workflow: "9".repeat(40) }, { releaseId: "99" }])
      await expect(approvedReleaseProvider(role, { ...binding, ...change })).rejects.toThrow(denied);
    f.env.GITHUB_JOB = "desktop";
    await expect(approvedReleaseProvider(role, binding)).rejects.toThrow(denied);
  },
);

it("recomputes the full review matrix and never reads an unapproved transition", async () => {
  const f = fixture();
  const peer = observer(f, "review", [
    await sealed(f),
    await companion(f, "linux"),
    await companion(f, "darwin"),
  ]);
  const { runReleaseGate, approvedReleaseProvider } = await gate();
  await runReleaseGate("--confirm");
  expect(peer.calls.filter((row) => row.operation === "desktop.read")).toHaveLength(3);
  const reviewer = await approvedReleaseProvider("review", release);
  await expect(
    reviewer.authenticatedRecord({ ...peer.transition, inputs: sha256("substitute") }),
  ).rejects.toThrow(denied);
  peer.state.mismatched = true;
  await expect(reviewer.authenticatedRecord(peer.transition)).rejects.toThrow(denied);
  peer.state.mismatched = false;
  peer.state.crossed = true;
  await expect(reviewer.authenticatedRecord(peer.transition)).rejects.toThrow(denied);
  expect(peer.state.writes).toBe(0);
  f.env.OCW_RELEASE_ID = "59";
  await expect(reviewer.authenticatedRecord(peer.transition)).rejects.toThrow(denied);
});

it("keeps isolated observation local, with no arbitrary commands, copied evidence or second runner", async () => {
  const f = fixture();
  const peer = observer(f, "installed", [await sealed(f)]);
  const launch = vi.fn();
  Object.assign(peer.channel, { isolatedRunner: async () => ({ launch, inspect: vi.fn(), shell: vi.fn() }) });
  const { approvedReleaseProvider } = await gate();
  const client = await approvedReleaseProvider("installed", context);
  await expect(client.isolatedRunner({ ...peer.transition, inputs: sha256("changed") })).rejects.toThrow(
    denied,
  );
  const runner = await client.isolatedRunner(peer.transition);
  expect(runner.inspect).toBeUndefined();
  expect(runner.shell).toBeUndefined();
  await expect(runner.launch({ journey: sha256("journey"), method: "shell" })).rejects.toThrow(denied);
  expect(launch).not.toHaveBeenCalled();
  await expect(client.isolatedRunner(peer.transition)).rejects.toThrow(denied);
  await expect(client.record(peer.transition, { upgrade: peer.inputs, recovery: {} })).rejects.toThrow(
    denied,
  );
  expect(peer.state.writes).toBe(0);
});

it("only the installed observer can request one desktop write after the separate issuance check", async () => {
  const f = fixture();
  const peer = observer(f, "installed", [await sealed(f)]);
  const observation = {
    upgrade: peer.inputs,
    recovery: { synthetic: true },
    continuity: { synthetic: true },
  };
  Object.assign(peer.channel, { isolatedRunner: async () => ({}) });
  const releaseGate = await gate();
  const client = await releaseGate.approvedReleaseProvider("installed", context);
  const runner = await client.isolatedRunner(peer.transition);
  const issuance = vi
    .spyOn(releaseGate, "requireDesktopObservation")
    .mockImplementation(async (value: unknown, row: unknown, source: unknown) => {
      if (value !== observation || !isDeepStrictEqual(row, peer.transition) || !runner || source !== runner)
        throw Error("not issued");
      return peer.observations;
    });
  try {
    const result = await client.record(peer.transition, observation);
    expect(result).toEqual(peer.record);
    expect(issuance).toHaveBeenCalledWith(observation, peer.transition, runner);
    await expect(client.record(peer.transition, observation)).rejects.toThrow(denied);
    const writes = peer.calls.filter((m) => m.operation === "desktop.record");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.payload).toEqual({ ...peer.record, observations: peer.observations });
  } finally {
    issuance.mockRestore();
  }
});

it("limits the Work Zone reader to the reviewed desktop transition and refuses inherited privileges", async () => {
  const f = fixture();
  const peer = observer(f, workZone, [await sealed(f)]);
  const { approvedReleaseProvider } = await gate();
  const client = await approvedReleaseProvider(workZone, context);
  await expect(client.signedPredecessor(context)).resolves.toEqual(peer.inputs.predecessor);
  await expect(client.canonical(target, releaseId)).resolves.toEqual(peer.canonical);
  for (const change of [
    { platform: "linux" },
    { inputs: sha256("wrong") },
    { releaseId: "77" },
    { attempt: "44" },
  ])
    await expect(client.authenticatedRecord({ ...peer.transition, ...change })).rejects.toThrow(denied);
  expect(peer.calls.some((row) => row.operation === "desktop.reviewed")).toBe(false);
  peer.state.reviewed = false;
  await expect(client.authenticatedRecord(peer.transition)).rejects.toThrow(denied);
  peer.state.reviewed = true;
  await expect(client.authenticatedRecord(peer.transition)).resolves.toEqual(peer.record);
  await expect(client.record(context, peer.record)).rejects.toThrow(denied);
  await expect(client.record(peer.transition, peer.record)).rejects.toThrow(denied);
  expect(peer.state.writes).toBe(0);
  f.env.OCW_RELEASE_BUILD = "1";
  await expect(approvedReleaseProvider(workZone, context)).rejects.toThrow(denied);
});

it("binds the one Work Zone report and publisher to the installed host for just the fixed journey", async () => {
  const f = fixture();
  const row = await sealed(f);
  const peer = observer(f, workZone, [row]);
  const root = directory();
  for (const [name, bytes] of row.bytes) writeFileSync(join(root, name), bytes);
  const resources = join(f.release, "win-unpacked/resources");
  const source = sha256("source");
  const issued = {
    issuedAt: Date.now() - 1,
    expiresAt: Date.now() + 60_000,
    evidence: sha256("journeys"),
    job: workZone,
    release: { ...release, source },
    platform: target.platform,
    arch: target.arch,
    installation: peer.record.evidence,
    stack: sha256("stack"),
    setup: 1,
    cleanup: 1,
    complete: 1,
    rebuilt: 0,
    skipped: 0,
    unexpected: 0,
    flaky: 0,
    journeys: Array.from({ length: 4 }, (_, id) => ({ id })),
  };
  const verify = vi.fn(async () => true);
  const launch = vi.fn(async () => issued);
  type Host = {
    verifyPublisher: (...args: unknown[]) => Promise<boolean>;
    runInstalledGate: (options: object) => Promise<object>;
  };
  Object.assign(peer.channel, {
    withInstallation: async (_value: object, visit: (host: object) => Promise<unknown>) =>
      visit({
        directory: root,
        resources,
        review: row.review,
        dist: join(f.root, "dist"),
        verifyPublisher: verify,
        runInstalledGate: launch,
        shell: vi.fn(),
      }),
  });
  const { approvedReleaseProvider } = await gate();
  const client = await approvedReleaseProvider(workZone, context);
  const publisher = [resources, row.review.executable, row.review.publisher];
  let retained: Host | undefined;
  const result = await client.withInstallation(context, async (host: Host) => {
    retained = host;
    expect(Object.keys(host).sort()).toEqual([
      "directory",
      "dist",
      "resources",
      "review",
      "runInstalledGate",
      "verifyPublisher",
    ]);
    const record = await client.authenticatedRecord(peer.transition);
    await expect(host.verifyPublisher(f.root, ...publisher.slice(1))).rejects.toThrow(denied);
    expect(await host.verifyPublisher(...publisher)).toBe(true);
    const options = {
      command: ["pnpm", "gate:compose"],
      allowBuild: false,
      executable: join(dirname(resources), "OCW.exe"),
      manifest: {
        ...context,
        source,
        image: peer.inputs.successor,
        format: "nsis-user",
        signature: "publisher-and-installer",
        installation: record.evidence,
      },
      checkpoint: async () => {},
    };
    await expect(host.runInstalledGate({ ...options, allowBuild: true })).rejects.toThrow(denied);
    await expect(host.runInstalledGate({ ...options, command: ["arbitrary"] })).rejects.toThrow(denied);
    await expect(host.runInstalledGate({ ...options, executable: "other" })).rejects.toThrow(denied);
    return host.runInstalledGate(options);
  });
  expect(launch).toHaveBeenCalledOnce();
  expect(verify).toHaveBeenCalledOnce();
  await expect(retained!.verifyPublisher(...publisher)).rejects.toThrow(denied);
  await expect(client.withInstallation(context, vi.fn())).rejects.toThrow(denied);
  await expect(client.record(context, { ...issued, evidence: sha256("new") })).rejects.toThrow(denied);
  expect(await client.record(context, structuredClone(result))).toBe(true);
  await expect(client.record(context, result)).rejects.toThrow(denied);
  expect(peer.calls.filter((row) => row.operation === "work-zone.record")).toHaveLength(1);
  expect(JSON.stringify(peer.calls)).not.toContain(f.root);
});

it("uses the actual job and live preflight permit even at the adapter boundary", async () => {
  const f = fixture();
  await gate();
  const { nativePublisherFor, resolveReleaseProvider } = await import(
    new URL("release-provider.mjs", scripts).href
  );
  const copy = Object.freeze({ ...target });
  const local = vi.fn(() => ({ keyId: f.policy.keyId, sign: vi.fn() }));
  Object.assign(f.peer.channel, { nativePublisher: local });
  const unchecked = { permitPolicy: () => f.policy, abortRelease: vi.fn() };
  await resolveReleaseProvider("signer", copy, () => copy, unchecked);
  await expect(nativePublisherFor(copy)).rejects.toThrow(denied);
  expect(local).not.toHaveBeenCalled();
  f.env.GITHUB_SHA = "8".repeat(40);
  await expect(resolveReleaseProvider("signer", copy, () => copy, unchecked)).rejects.toThrow(denied);
});
