import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_ARTIFACT_DOCUMENT_MAX_BYTES } from "@ocw/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as transport from "./artifact-upload.js";
import {
  type CheckedSessionArtifact,
  prepareSessionArtifact,
  publishSessionArtifact,
  type SessionArtifactSource,
} from "./session-artifact.js";
import * as files from "./session-files.js";
import { SessionInventory } from "./session-inventory.js";

const path = "report.md";
const contents = "# Test report\n";
let base: string, root: string, inventory: SessionInventory;
function lease(cwd: string) {
  const entry = statSync(cwd, { bigint: true });
  const identity = `${entry.dev}:${entry.ino}`;
  return {
    revision: { kind: "non_git" } as const,
    physical: { cwd: identity, root: identity, git: false },
    assertCurrent: vi.fn(async () => {}),
  };
}
let checkout: ReturnType<typeof lease>;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "doc-")));
  root = join(base, "checkout");
  mkdirSync(root);
  checkout = lease(root);
  inventory = new SessionInventory(root, checkout);
  writeFileSync(join(root, path), contents);
});
afterEach(() => {
  vi.restoreAllMocks();
  inventory.retire();
  rmSync(base, { recursive: true, force: true });
});
async function fixture(name = path) {
  const socket = new AbortController();
  const result = await inventory.lookup({ kind: "search", prefix: name }, socket.signal, () => true);
  if (!result.ok || result.files.length !== 1) throw Error("No fixture selection");
  const selection = result.files[0]!;
  const active = { cwd: root, sessionId: randomUUID(), files: inventory, checkout };
  const command = {
    sessionId: active.sessionId,
    transferId: randomUUID(),
    selectionIdentity: selection.identity,
    checkoutGeneration: inventory.generation,
    policyRevision: 1,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const policy = { ...command, mode: "encrypted_only", maxBytes: SESSION_ARTIFACT_DOCUMENT_MAX_BYTES };
  const authorize = vi.fn(async (_size: number, _signal: AbortSignal): Promise<unknown> => policy);
  const observed = createHash("sha256");
  const upload = vi.fn(async ({ body }: CheckedSessionArtifact) => {
    for await (const chunk of body) observed.update(chunk);
  });
  const source: SessionArtifactSource = {
    contentType: "text/markdown",
    upload,
    command,
    selection,
    active: () => active,
    signal: socket.signal,
    authorize,
  };
  return { source, active, policy, authorize, socket, upload, observed };
}

it("refuses a same-size replacement of the selected file before hashing", async () => {
  const { source, authorize } = await fixture();
  renameSync(join(root, path), join(base, "prior"));
  writeFileSync(join(root, path), contents.replace("Test", "Next"));
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "source_changed" });
  expect(authorize).not.toHaveBeenCalled();
});

it("hashes the selected descriptor only after a current decision and closes it", async () => {
  const { source, authorize, upload, observed } = await fixture();
  const open = vi.spyOn(files, "openSessionFileForRead");
  expect(await prepareSessionArtifact(source)).toStrictEqual({
    ok: true,
    manifest: {
      sizeBytes: Buffer.byteLength(contents),
      contentType: "text/markdown",
      checks: "passed",
      sha256: createHash("sha256").update(contents).digest("hex"),
      policyRevision: 1,
    },
  });
  expect(authorize).toHaveBeenCalledExactlyOnceWith(Buffer.byteLength(contents), expect.any(AbortSignal));
  expect(open).toHaveBeenCalledBefore(authorize);
  expect(authorize).toHaveBeenCalledBefore(upload);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(observed.digest("hex")).toBe(createHash("sha256").update(contents).digest("hex"));
  expect((await open.mock.results[0]!.value).handle.fd).toBe(-1);
});

it("rejects a mistaken reservation of the same physical directory", async () => {
  const { source, active, authorize } = await fixture();
  active.checkout = lease(root);
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "source_changed" });
  expect(authorize).not.toHaveBeenCalled();
});

it.each(["generation", "identity", "session", "inventory", "cwd", "offline", "expired", "cancelled"])(
  "requires the selected host and original authority (%s)",
  async (reason) => {
    const { source, active, authorize, socket } = await fixture();
    switch (reason) {
      case "generation":
        source.command.checkoutGeneration = randomUUID();
        break;
      case "identity":
        source.command.selectionIdentity = "a".repeat(43);
        break;
      case "session":
        source.command.sessionId = randomUUID();
        break;
      case "inventory":
        inventory.retire();
        break;
      case "cwd":
        active.cwd = base;
        break;
      case "offline":
        source.active = () => undefined;
        break;
      case "expired":
        source.selection.expiresAt = new Date(0).toISOString();
        break;
      case "cancelled":
        socket.abort();
        break;
    }
    expect((await prepareSessionArtifact(source)).ok).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  },
);

it.each([
  "../report.md",
  "/report.md",
  ".git/config",
  "nested/.env",
  "NUL.txt",
  "linked.md",
  "data\\note.txt",
])("refuses unselected or excluded names before approval (%s)", async (name) => {
  const { source, authorize } = await fixture();
  symlinkSync(join(root, path), join(root, "linked.md"));
  source.selection.path = name;
  expect((await prepareSessionArtifact(source)).ok).toBe(false);
  expect(authorize).not.toHaveBeenCalled();
});

it.each(["symlink", "hardlink", "alias"])("rejects changed links before policy (%s)", async (change) => {
  const { source, active, authorize } = await fixture();
  if (change === "symlink") {
    renameSync(join(root, path), join(base, path));
    symlinkSync(join(base, path), join(root, path));
  } else if (change === "hardlink") linkSync(join(root, path), join(base, path));
  else {
    active.cwd = join(base, "alias");
    symlinkSync(root, active.cwd, "dir");
    checkout.physical.cwd = active.cwd;
  }
  expect((await prepareSessionArtifact(source)).ok).toBe(false);
  expect(authorize).not.toHaveBeenCalled();
});

it.each([
  [{ mode: "disabled" }, "storage_disabled"],
  [{ policyRevision: 2 }, "policy_changed"],
  [{ transferId: randomUUID() }, "policy_changed"],
  [{ sessionId: randomUUID() }, "policy_changed"],
  [{ checkoutGeneration: randomUUID() }, "policy_changed"],
  [{ selectionIdentity: "z".repeat(43) }, "policy_changed"],
  [{ expiresAt: new Date(Date.now() + 120000).toISOString() }, "policy_changed"],
  [{ expiresAt: new Date(0).toISOString() }, "access_denied"],
  [{ maxBytes: 1 }, "too_large"],
  [{ maxBytes: 0 }, "access_denied"],
  [{ extra: true }, "access_denied"],
] as const)("checks policy before a single read (%#)", async (extra, error) => {
  const { source, authorize, policy } = await fixture();
  const open = vi.spyOn(files, "openSessionFileForRead");
  authorize.mockImplementation(async () => {
    const { handle } = await open.mock.results[0]!.value;
    vi.spyOn(handle, "read");
    return { ...policy, ...extra };
  });
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error });
  const { handle } = await open.mock.results[0]!.value;
  expect(handle.read).not.toHaveBeenCalled();
  expect(handle.fd).toBe(-1);
});

it.each(["replace", "edit", "retire", "lease", "exit", "abort", "denied", "withdraw"])(
  "stops and closes the descriptor on a change during authorization (%s)",
  async (change) => {
    const { source, authorize, active, policy, socket } = await fixture();
    const open = vi.spyOn(files, "openSessionFileForRead");
    authorize.mockImplementation(async () => {
      switch (change) {
        case "replace":
          renameSync(join(root, path), join(base, path));
          writeFileSync(join(root, path), contents);
          break;
        case "edit":
          writeFileSync(join(root, path), contents.replace("Test", "Next"));
          break;
        case "retire":
          inventory.retire();
          break;
        case "lease":
          active.checkout = lease(root);
          break;
        case "exit":
          source.active = () => ({ ...active });
          break;
        case "abort":
          socket.abort();
          return new Promise(() => {});
        case "denied":
          throw Error(root);
        case "withdraw":
          checkout.assertCurrent.mockRejectedValue(Error(root));
          break;
      }
      return policy;
    });
    const outcome = await prepareSessionArtifact(source);
    expect(outcome).toEqual({
      ok: false,
      error: expect.stringMatching(/^(source_changed|unavailable|cancelled|access_denied)$/),
    });
    expect((await open.mock.results[0]!.value).handle.fd).toBe(-1);
  },
);

it("enforces the device bound before asking to hash", async () => {
  writeFileSync(join(root, path), Buffer.alloc(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES + 1));
  const { source, authorize } = await fixture();
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "too_large" });
  expect(authorize).not.toHaveBeenCalled();
});

it("refuses a blocking finding split across read chunks before proposing a manifest", async () => {
  const prefix = " ".repeat(64 * 1024 - 4);
  const blocked = ["DB_", "PASSWORD", "=", "fixture-only"].join("");
  writeFileSync(join(root, path), prefix + blocked);
  const { source, upload } = await fixture();
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "unsafe_content" });
  expect(upload).not.toHaveBeenCalled();
});

it.each(["", `${"a".repeat(65535)}✓${"Document\n".repeat(8000)}`])(
  "protects every checked byte, including an empty file and split UTF-8 (%#)",
  async (text) => {
    writeFileSync(join(root, path), text);
    const { source, upload, observed, policy } = await fixture();
    policy.mode = "enabled";
    const outcome = await prepareSessionArtifact(source);
    expect(outcome.ok).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(observed.digest("hex")).toEqual(createHash("sha256").update(text).digest("hex"));
  },
);

it.each(["type", "binary", "active", "checker"])(
  "never starts upload after failed inspection (%s)",
  async (reason) => {
    if (reason === "binary") writeFileSync(join(root, path), Uint8Array.of(0, 255));
    if (reason === "active") writeFileSync(join(root, path), "<script>");
    const { source, upload } = await fixture();
    if (reason === "type") source.contentType = "text/plain";
    if (reason === "checker")
      vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(() => {
        throw Error(root);
      });
    expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "unsafe_content" });
    expect(upload).not.toHaveBeenCalled();
  },
);

it.each(["link", "edit", "alias", "retire", "exit", "disconnect", "before confirmation"])(
  "revokes checked input on host changes (%s)",
  async (reason) => {
    const original = "First block\n".repeat(10000);
    writeFileSync(join(root, path), original);
    const { source, socket, upload } = await fixture();
    const open = vi.spyOn(files, "openSessionFileForRead");
    let count = 0;
    upload.mockImplementation(async ({ body, manifest, signal, assertCurrent }) => {
      expect(Object.isFrozen(manifest)).toBe(true);
      expect(signal.aborted).toBe(false);
      await assertCurrent();
      for await (const chunk of body) {
        expect(chunk.byteLength).toBeGreaterThan(0);
        count++;
        switch (reason) {
          case "link":
            renameSync(join(root, path), join(base, path));
            symlinkSync(join(base, path), join(root, path));
            break;
          case "edit":
            writeFileSync(join(root, path), original.replace("First", "Other"));
            break;
          case "alias":
            linkSync(join(root, path), join(base, path));
            break;
          case "retire":
            inventory.retire();
            break;
          case "exit":
            source.active = () => undefined;
            break;
          case "disconnect":
            socket.abort();
            break;
        }
      }
      if (reason === "before confirmation")
        writeFileSync(join(root, path), original.replace("First", "Other"));
    });
    const result = await prepareSessionArtifact(source);
    expect(result).toEqual({
      ok: false,
      error: expect.stringMatching(/^(source_changed|cancelled|unavailable|transfer_failed)$/),
    });
    expect(count).toBe(reason === "before confirmation" ? 2 : 1);
    expect((await open.mock.results[0]!.value).handle.fd).toBe(-1);
  },
);

it.each(["skip", "prefix", "again", "modified", "transport"])(
  "withholds confirmation on a failed protected stream (%s)",
  async (reason) => {
    const { source, upload } = await fixture();
    let retained: CheckedSessionArtifact | undefined;
    upload.mockImplementation(async (value) => {
      retained = value;
      if (reason === "skip") return;
      if (reason === "transport") throw Error(root);
      for await (const chunk of value.body) {
        if (reason === "prefix") break;
        if (reason === "modified") chunk.fill(0);
      }
      if (reason === "again")
        await value.body[Symbol.asyncIterator]()
          .next()
          .catch(() => undefined);
    });
    expect(await prepareSessionArtifact(source)).toStrictEqual({
      ok: false,
      error: reason === "modified" ? "verification_failed" : "transfer_failed",
    });
    expect(retained?.signal.aborted).toBe(true);
    await expect(retained?.body[Symbol.asyncIterator]().next()).rejects.toBeDefined();
  },
);

it("applies the shorter live decision lifetime even while waiting for the protected peer", async () => {
  const { source, upload, authorize, policy } = await fixture();
  const timers: { delay: number; timer: AbortController }[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
    const timer = new AbortController();
    timers.push({ delay, timer });
    return timer.signal;
  });
  authorize.mockImplementation(async () => ({
    ...policy,
    expiresAt: new Date(Date.now() + 12000).toISOString(),
  }));
  upload.mockImplementation(() => {
    timers.at(-1)?.timer.abort();
    return new Promise(() => {});
  });
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "expired" });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(timers[0]?.delay).toBeGreaterThan(12000);
  expect(timers.at(-1)?.delay).toBeLessThanOrEqual(12000);
});

it("withholds the first byte when the selection becomes ineligible during signing", async () => {
  const { source, upload } = await fixture();
  let received = 0;
  upload.mockImplementation(async ({ body }) => {
    writeFileSync(join(root, ".gitignore"), path);
    for await (const chunk of body) received += chunk.length;
  });
  expect((await prepareSessionArtifact(source)).ok).toBe(false);
  expect(received).toBe(0);
});

it("erases a borrowed buffer even if the consumer abandons the iterator", async () => {
  const { source, upload } = await fixture();
  let borrowed: Uint8Array | undefined;
  upload.mockImplementation(async ({ body }) => {
    const step = await body[Symbol.asyncIterator]().next();
    if (!step.done) borrowed = step.value;
  });
  expect(await prepareSessionArtifact(source)).toStrictEqual({ ok: false, error: "transfer_failed" });
  expect(borrowed?.length).toBe(Buffer.byteLength(contents));
  expect(borrowed?.every((value) => value === 0)).toBe(true);
});

it("keeps raw lease failures inside the local check boundary", async () => {
  const { source, upload } = await fixture();
  let fixed = false;
  upload.mockImplementation(async ({ assertCurrent }) => {
    checkout.assertCurrent.mockRejectedValue(Error(root));
    try {
      await assertCurrent();
    } catch (error) {
      fixed = error instanceof Error && error.message === "source_changed";
      throw error;
    }
  });
  expect((await prepareSessionArtifact(source)).ok).toBe(false);
  expect(fixed).toBe(true);
});

it("refuses executable document metadata or a script header before upload", async () => {
  if (process.platform === "win32") writeFileSync(join(root, path), "@echo off");
  else chmodSync(join(root, path), 0o755);
  const { source, upload } = await fixture();
  expect((await prepareSessionArtifact(source)).ok).toBe(false);
  expect(upload).not.toHaveBeenCalled();
});

it.each(["verified", "uploading", "verifying", "different", "unknown"])(
  "after command memory loss accepts only the same confirmed observation (%s)",
  async (state) => {
    const { source, policy, socket } = await fixture();
    const command = { ...source.command, expiresAt: source.selection.expiresAt };
    const manifest = {
      sizeBytes: Buffer.byteLength(contents),
      sha256: createHash("sha256").update(contents).digest("hex"),
      contentType: "text/markdown",
      checks: "passed",
      policyRevision: 1,
    };
    const authority = {
      attemptId: randomUUID(),
      stagingId: randomUUID(),
      organizationId: randomUUID(),
      transferId: command.transferId,
      sessionId: command.sessionId,
      policyRevision: 1,
      expiresAt: command.expiresAt,
      storageOrigin: "https://storage.invalid",
      bucket: "fixture",
    };
    const claim = {
      operationId: randomUUID(),
      selection: source.selection,
      authority,
      policy: { ...policy, expiresAt: command.expiresAt },
      manifest,
    };
    const receipt = {
      transferId: command.transferId,
      attemptId: authority.attemptId,
      receiptId: randomUUID(),
    };
    const verified = { ...claim, state: "verified", receiptId: receipt.receiptId };
    const upload = vi.spyOn(transport, "createArtifactUploader").mockImplementation(() => source.upload);
    const complete = vi.spyOn(transport, "completeSessionArtifact").mockResolvedValue(receipt);
    const check = vi.spyOn(transport, "claimSessionArtifact").mockImplementation(async () => {
      if (state === "unknown") return { state };
      if (state === "different") return { ...verified, manifest: { ...manifest, sha256: "0".repeat(64) } };
      if (state === "verified" || complete.mock.calls.length) return verified;
      return { ...claim, state };
    });
    const open = vi.spyOn(files, "openSessionFileForRead");
    const result = await publishSessionArtifact({
      runtime: {
        serverUrl: "https://workspace.invalid",
        deviceJwt: async () => {
          throw Error("No network");
        },
      },
      command,
      organizationId: authority.organizationId,
      signal: socket.signal,
      active: source.active,
    });
    if (state === "unknown" || state === "different") expect(result.ok).toBe(false);
    else {
      expect(result).toStrictEqual({
        type: "ack",
        commandId: command.transferId,
        ok: true,
        artifactReceipt: { transferId: command.transferId, receiptId: receipt.receiptId },
      });
      expect(check.mock.calls.length).toBeGreaterThan(1);
    }
    expect(upload).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(Number(state === "uploading" || state === "verifying"));
    if (state === "unknown") expect(open).not.toHaveBeenCalled();
    else {
      expect(open).toHaveBeenCalledTimes(1);
      expect((await open.mock.results[0]!.value).handle.fd).toBe(-1);
    }
  },
);
