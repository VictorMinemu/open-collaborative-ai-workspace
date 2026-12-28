import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DeviceToServerFrame,
  ResumeFrame,
  SESSION_FILE_LOOKUP_LIMITS,
  ServerToDeviceFrame,
  SessionEvent,
  type SessionFileSelection,
  SessionFilesQueryFrame,
  SessionFilesResultFrame,
} from "@ocw/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { DeviceLink } from "./device-link.js";
import { SessionInventory } from "./session-inventory.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

const correlation = () => ({
  requestId: randomUUID(),
  sessionId: randomUUID(),
  checkoutGeneration: randomUUID(),
  deadline: new Date(Date.now() + 4_000).toISOString(),
});
const sample = () => ({
  path: "docs/a.md",
  identity: "a".repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const success = (...files: SessionFileSelection[]) => ({ ok: true as const, files, truncated: false });
const denied = { ok: false, reason: "unavailable" };

it("drops a pending inventory across disconnect and ignores a later unsolicited echo", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const base = `127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const fixture = await signedDeviceFixture(`http://${base}`);
  const received: DeviceToServerFrame[][] = [];
  const welcomes: ServerToDeviceFrame[] = [];
  const pending: SessionFilesResultFrame = {
    type: "session.files.result",
    ...correlation(),
    result: success(sample()),
  };
  const barrier = Promise.withResolvers<void>();
  wss.on("connection", (socket, request) => {
    const frames: DeviceToServerFrame[] = [];
    received.push(frames);
    const prove = fixture.prove(socket, request);
    socket.once("message", (data) => {
      prove(JSON.parse(String(data)));
      socket.on("message", (message) => {
        const frame = DeviceToServerFrame.parse(JSON.parse(String(message)));
        frames.push(frame);
        if (frame.type === "hello")
          socket.send(
            JSON.stringify({
              type: "welcome",
              deviceId: fixture.binding.deviceId,
              organizationId: fixture.binding.organizationId,
              resume: 1,
              eventReceipts: 1,
              checkout: 1,
              sessionFiles: 1,
              promptFileRefs: 1,
            }),
          );
        if (frame.type === "resume") socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
        if (frame.type === "heartbeat") {
          if (received.length === 1) socket.terminate();
          else barrier.resolve();
        }
      });
    });
  });
  let buffered: number | undefined;
  const link = new DeviceLink({
    url: `ws://${base}/runtime/ws`,
    getSignedCredential: fixture.credential,
    onOpenFrames: () => [
      {
        type: "hello",
        protocolVersion: 1,
        device: { name: "Fixture", platform: "linux" },
        runtimes: [],
        sessions: [],
        checkout: 1,
        ...(received.length === 1 ? { sessionFiles: 1 } : {}),
      },
    ],
    onCommand: () => {
      throw Error("unexpected command");
    },
    onServerFrame: (frame) => {
      if (frame.type === "welcome") welcomes.push(frame);
    },
    onResumeCheckouts: () => [],
    onDisconnect: () => {
      if (received.length !== 1) return;
      link.send(pending);
      buffered = link.queuedFrames;
    },
    onReady: () => {
      link.send({ type: "heartbeat" });
    },
    backoffMinMs: 10,
    backoffMaxMs: 20,
    heartbeatMs: 60_000,
  });
  try {
    link.start();
    await barrier.promise;
    expect(welcomes).toHaveLength(2);
    expect(welcomes[0]).toMatchObject({ sessionFiles: 1 });
    expect(welcomes[0]).not.toHaveProperty("promptFileRefs");
    expect(welcomes[1]).not.toHaveProperty("sessionFiles");
    expect(welcomes[1]).not.toHaveProperty("promptFileRefs");
    expect(received[1]?.map((frame) => frame.type)).toEqual(["hello", "resume", "heartbeat"]);
    expect(buffered).toBe(0);
    expect(link.queuedFrames).toBe(0);
  } finally {
    await link.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

it("bounds every directional frame and excludes paths from failure, lease evidence and retained-only sessions", () => {
  const envelope = correlation();
  const query = { type: "session.files.query", ...envelope, query: { kind: "search", prefix: "src/" } };
  const reply = { type: "session.files.result", ...envelope, result: success(sample()) };
  expect(ServerToDeviceFrame.parse(query)).toEqual(query);
  expect(DeviceToServerFrame.parse(reply)).toEqual(reply);
  expect(DeviceToServerFrame.safeParse(query).success).toBe(false);
  expect(ServerToDeviceFrame.safeParse(reply).success).toBe(false);
  for (const prefix of [
    "../",
    "a/..",
    "/tmp",
    "x\\y",
    "a".repeat(SESSION_FILE_LOOKUP_LIMITS.maxPrefixChars + 1),
  ]) {
    expect(SessionFilesQueryFrame.safeParse({ ...query, query: { kind: "search", prefix } }).success).toBe(
      false,
    );
  }
  for (const extra of [{ deviceId: randomUUID() }, { organizationId: randomUUID() }, { file: sample() }]) {
    expect(ServerToDeviceFrame.safeParse({ ...query, ...extra }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse({ ...reply, ...extra }).success).toBe(false);
  }
  for (const result of [
    { ...denied, path: "x.txt" },
    success({ ...sample(), path: ".git/config" }),
    success({ ...sample(), path: "../a" }),
    success({ ...sample(), identity: "123" }),
    success(...Array.from({ length: 21 }, sample)),
    success(
      ...Array.from({ length: 20 }, (_, i) => ({
        ...sample(),
        path: `${i}/${"界".repeat(240)}/${"界".repeat(240)}/${"界".repeat(240)}`,
      })),
    ),
  ])
    expect(SessionFilesResultFrame.safeParse({ ...reply, result }).success).toBe(false);
  for (const path of [
    ".ocw/uploads/asset.md",
    "NUL.txt",
    "COM¹/file",
    "private.key/visible",
    ".opencode/data.json",
    "a\u0085file",
  ]) {
    const selection = { ...sample(), path };
    expect(SessionFilesResultFrame.safeParse({ ...reply, result: success(selection) }).success).toBe(false);
    expect(
      SessionFilesQueryFrame.safeParse({ ...query, query: { kind: "validate", selection } }).success,
    ).toBe(false);
  }
  const { sessionId, checkoutGeneration } = envelope;
  const bound = { sessionId, checkoutGeneration };
  const resume = { type: "resume", sessions: [sessionId], checkouts: [bound] };
  expect(ResumeFrame.parse(resume)).toEqual(resume);
  expect(ResumeFrame.safeParse({ ...resume, sessions: [], retained: [sessionId] }).success).toBe(false);
  expect(ResumeFrame.safeParse({ ...resume, checkouts: [bound, bound] }).success).toBe(false);
  expect(ResumeFrame.safeParse({ ...resume, checkouts: [{ ...bound, path: "file.txt" }] }).success).toBe(
    false,
  );
  const other = randomUUID();
  expect(
    ResumeFrame.safeParse({
      ...resume,
      sessions: [sessionId, other],
      checkouts: [bound, { sessionId: other, checkoutGeneration }],
    }).success,
  ).toBe(false);
  expect(
    ResumeFrame.safeParse({
      ...resume,
      sessions: [sessionId, sessionId.toUpperCase()],
      checkouts: [bound, { sessionId: sessionId.toUpperCase(), checkoutGeneration: randomUUID() }],
    }).success,
  ).toBe(false);
  expect(SessionEvent.safeParse({ type: "session.started", checkoutGeneration }).success).toBe(false);
});

describe("lease-bound session inventory", () => {
  let root: string;
  let inventory: SessionInventory;
  let assertCurrent: ReturnType<typeof vi.fn<() => Promise<void>>>;
  function file(path: string, body = "fixture") {
    const name = join(root, path);
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, body);
    return name;
  }
  const signal = new AbortController().signal;
  const search = (prefix = "", selection = inventory) =>
    selection.lookup({ kind: "search", prefix }, signal, () => true);
  const validate = (selection: SessionFileSelection, files = inventory) =>
    files.lookup({ kind: "validate", selection }, signal, () => true);
  async function first(prefix: string) {
    const result = await search(prefix);
    if (!result.ok || result.files.length !== 1 || result.truncated) throw Error("expected one checked file");
    return result.files[0]!;
  }
  beforeEach(() => {
    root = join(realpathSync(mkdtempSync(join(tmpdir(), "ocw-inventory-"))), "checkout");
    mkdirSync(root);
    assertCurrent = vi.fn(async () => {});
    inventory = new SessionInventory(root, { revision: { kind: "non_git" }, assertCurrent });
  });
  afterEach(() => {
    inventory.retire();
    vi.restoreAllMocks();
    rmSync(dirname(root), { recursive: true, force: true });
  });
  it("rechecks an exact selection and its lease, timestamp, path and file identity on every use", async () => {
    const name = "docs/Design Notes 文.txt";
    const path = file(name);
    file("docs/other.txt");
    const selection = await first("docs/Design");
    expect(selection).toEqual({
      path: name,
      identity: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expiresAt: expect.any(String),
    });
    expect(Date.parse(selection.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(selection.expiresAt)).toBeLessThanOrEqual(
      Date.now() + SESSION_FILE_LOOKUP_LIMITS.selectionMs,
    );
    expect(await validate(selection)).toEqual(success(selection));
    expect(await validate(selection)).toEqual(success(selection));
    const next = new SessionInventory(root, { revision: { kind: "non_git" }, assertCurrent });
    expect(next.generation).not.toBe(inventory.generation);
    expect(await validate(selection, next)).toEqual(denied);
    expect(await validate({ ...selection, path: "docs/other.txt" })).toEqual(denied);
    expect(await validate({ ...selection, expiresAt: new Date(Date.now() + 10000).toISOString() })).toEqual(
      denied,
    );
    expect(await validate({ ...selection, identity: "x".repeat(43) })).toEqual(denied);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(selection.expiresAt));
    expect(await validate(selection)).toEqual(denied);
    clock.mockRestore();
    renameSync(path, join(root, "moved.txt"));
    expect(await validate(selection)).toEqual(denied);
    file(name);
    expect(await validate(selection)).toEqual(denied);
    const replaced = await first("docs/Design");
    writeFileSync(path, "changed");
    expect(await validate(replaced)).toEqual(denied);
    expect(assertCurrent).toHaveBeenCalled();
  });

  it("lists a folder without Git whose root holds only a sandbox's .git placeholders, never a real repository", async () => {
    file("notes.txt");
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), "");
    const listed = await search("notes");
    expect(listed.ok && listed.files.map((f) => f.path)).toEqual(["notes.txt"]);
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(root, ".git", "objects"));
    mkdirSync(join(root, ".git", "refs"));
    const withheld = await search("notes");
    expect(withheld.ok && withheld.files).toEqual([]);
  });

  it("omits hidden, ignored and reserved entries, links, devices, aliases and paths with controls", async () => {
    const secret = file(".env");
    for (const name of [
      ".ocw/uploads/drop.txt",
      ".ocw-worktrees/w/private",
      ".git-cache/obj",
      ".codex/instructions.md",
      ".claude/file.md",
      ".mcp.json",
      "credentials.json",
      "id_ed25519",
      "key.pem",
      "device-token",
      "sub/.hidden/inside.txt",
      "secret.key/visible",
      "visible.info/.git/config",
    ])
      file(name);
    if (process.platform !== "win32") {
      for (const name of [
        "NUL.txt",
        "COM¹.txt",
        "Lpt0/file",
        "con/valid",
        "aux.txt",
        "trailing.",
        "alias~1",
        "notes:stream",
        "line\nfeed",
        "control\u0085name",
        "a\u202eb",
        "nul .txt",
      ])
        file(name);
      symlinkSync(secret, join(root, "alias"));
      symlinkSync("/dev/null", join(root, "device"));
      symlinkSync(join(root, "sub"), join(root, "internal"));
      const outside = join(dirname(root), "other-checkout");
      mkdirSync(outside);
      writeFileSync(join(outside, "private.txt"), "outside");
      symlinkSync(outside, join(root, "outside"));
      execFileSync("mkfifo", [join(root, "pipe")]);
    }
    linkSync(secret, join(root, "ordinary.txt"));
    file("sub/ok.txt");
    file("docs/clean.md");
    const result = await search();
    expect(result).toEqual({
      ok: true,
      truncated: false,
      files: [
        expect.objectContaining({ path: "docs/clean.md" }),
        expect.objectContaining({ path: "sub/ok.txt" }),
      ],
    });
    const selection = await first("docs/");
    renameSync(join(root, "docs"), join(root, "renamed"));
    symlinkSync(join(root, "renamed"), join(root, "docs"), process.platform === "win32" ? "junction" : "dir");
    expect(await validate(selection)).toEqual(denied);
    const after = await search("docs/");
    expect(after).toEqual(success());
  });

  it("respects Git ignores for dirty and clean names, including a new exclusion after discovery", async () => {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: devNull,
            GIT_TERMINAL_PROMPT: "0",
          },
        },
      );
    git("init", "-q", "-b", "main");
    file("clean.ts");
    file("dirty.ts");
    git("add", "clean.ts", "dirty.ts");
    git("commit", "-qm", "fixture");
    file("dirty.ts", "edited");
    file("new.ts");
    file("local.txt");
    file("private/info");
    file("sub/secret.tmp");
    file("sub/.gitignore", "*.tmp\n");
    file(".gitignore", "private/\nlocal.txt\n");
    file(".git/info/exclude", "denied.ts\n");
    file("denied.ts");
    inventory = new SessionInventory(root, {
      revision: { kind: "commit", sha: "a".repeat(40) },
      assertCurrent,
    });
    const result = await search();
    expect(result.ok && result.files.map((f) => f.path)).toEqual(["clean.ts", "dirty.ts", "new.ts"]);
    const selected = await first("dirty");
    expect(await validate(selected)).toEqual(success(selected));
    file(".gitignore", "dirty.ts\n");
    expect(await validate(selected)).toEqual(denied);
  });

  it("withholds a non-Git subtree with its own ignore rules and narrows a prefix before traversing", async () => {
    file("private/.gitignore", "*.md\n");
    file("private/hidden.md");
    file("docs/z.md");
    file("docs/A.md");
    file("docs/文.md");
    file(`elsewhere/${"sub/".repeat(20)}over.txt`);
    const docs = await search("docs/");
    expect(docs.ok && docs.files.map((f) => f.path)).toEqual(["docs/A.md", "docs/z.md", "docs/文.md"]);
    expect(docs.ok && docs.truncated).toBe(false);
    const all = await search();
    expect(all.ok && all.files.map((f) => f.path)).toEqual(["docs/A.md", "docs/z.md", "docs/文.md"]);
    expect(all.ok && all.truncated).toBe(true);
    expect(await search("private/")).toEqual(success());
  });

  it("bounds candidate count and UTF-8 bytes and reports that a traversal was cut short", async () => {
    for (let i = 0; i < 31; i++) file(`pick/${String(i).padStart(2, "0")}.txt`);
    const many = await search("pick/");
    if (!many.ok) throw Error("lookup refused");
    expect(many.truncated).toBe(true);
    expect(many.files).toHaveLength(SESSION_FILE_LOOKUP_LIMITS.maxFiles);
    expect(many.files[0]?.path).toBe("pick/00.txt");
    expect(many.files.at(-1)?.path).toBe("pick/19.txt");
    // JSON escaping reaches the wire budget even on systems with a 1024-byte pathname limit.
    const segment = process.platform === "win32" ? "界".repeat(78) : '"'.repeat(111);
    const long = `long/${`${segment}/`.repeat(7)}`;
    for (let i = 0; i < 20; i++) file(long + i);
    const bytes = await search("long/");
    if (!bytes.ok) throw Error("lookup refused");
    expect(bytes.truncated).toBe(true);
    expect(bytes.files.length).toBeGreaterThan(0);
    expect(bytes.files.length).toBeLessThan(20);
    const frame = { type: "session.files.result", ...correlation(), result: bytes };
    expect(SessionFilesResultFrame.parse(frame)).toEqual(frame);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(SESSION_FILE_LOOKUP_LIMITS.maxBytes);
    for (let i = 0; i < 48; i++) mkdirSync(join(root, `folder-${i}`));
    expect(await search("folder-")).toEqual({ ok: true, files: [], truncated: true });
  });

  it("stops after the entry budget and discards a file replaced during the final lease check", async () => {
    file("keep-me.txt");
    const selection = await first("keep");
    assertCurrent.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      renameSync(join(root, selection.path), join(root, "retired.txt"));
      file(selection.path);
    });
    expect(await validate(selection)).toEqual(denied);
    for (let i = 0; i < 1025; i++) file(`wide/a${i}`);
    expect(await search("wide/no-match")).toEqual({ ok: true, files: [], truncated: true });
  });

  it("discards a result when the socket, registration or lease stops being current", async () => {
    file("ok.txt");
    const controller = new AbortController();
    const query = { kind: "search" as const, prefix: "ok" };
    const promise = inventory.lookup(query, controller.signal, () => true);
    controller.abort();
    expect(await promise).toEqual(denied);
    const current = vi.fn(() => true);
    assertCurrent.mockImplementationOnce(async () => {
      current.mockReturnValue(false);
    });
    expect(await inventory.lookup(query, signal, current)).toEqual(denied);
    assertCurrent.mockRejectedValueOnce(Error("synthetic lease loss"));
    expect(await search()).toEqual(denied);
    assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("retired while selecting"));
    expect(await search()).toEqual(denied);
    inventory.retire();
    expect(await search()).toEqual(denied);
  });
});
