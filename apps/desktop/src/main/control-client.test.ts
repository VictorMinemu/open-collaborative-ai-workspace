import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalControlCommand,
  type LocalEditorOperation,
  localControlAddress,
  workspaceViewerKey,
} from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlSocketServer,
  controlSocketPath as daemonSocketPath,
} from "../../../local-runtime/src/control-socket.js";
import { controlWitness } from "../../../local-runtime/src/singleton.js";
import {
  authenticatedControlRequest,
  authenticatedControlStatus,
  type ControlCommand,
  ControlError,
  controlSocketPath,
  requestDesktopEditor,
} from "./control-client";

let dir: string;
let sock: string;
let server: Server | null = null;
let runtime: ControlSocketServer | undefined;
let current: ReturnType<typeof synthetic>;
const ownerAuthority = { control: () => current };
const controlRequest = authenticatedControlRequest(ownerAuthority);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-ctl-")));
  sock = controlSocketPath(dir);
  current = synthetic();
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

function serve(handler: (req: Record<string, unknown>) => string | null): Promise<void> {
  server = createServer((s) => {
    s.setEncoding("utf8");
    let buf = "";
    s.on("data", (c: string) => {
      buf += c;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      const reply = handler(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
      if (reply !== null) s.write(reply);
    });
  });
  return new Promise((r) =>
    server!.listen(sock, () => {
      chmodSync(sock, 0o600);
      linkSync(sock, controlWitness(sock, lstatSync(sock, { bigint: true })));
      r();
    }),
  );
}

function synthetic() {
  return {
    kind: "desktop-control-v1" as const,
    installationId: randomUUID(),
    generation: 1,
    token: randomBytes(32).toString("hex"),
  };
}
describe("protected desktop controls", () => {
  it("authenticates every command and rejects an old caller after the installation rotates", async () => {
    const initial = synthetic();
    let active = initial;
    const owner = { control: () => active };
    const dispatched: ControlCommand[] = [];
    runtime = new ControlSocketServer(
      sock,
      async (req) => {
        dispatched.push(LocalControlCommand.parse(req));
        return { operation: req.cmd };
      },
      undefined,
      owner,
    );
    await runtime.listen();
    const commands: ControlCommand[] = [
      { cmd: "status" },
      { cmd: "listProjects" },
      { cmd: "addProject", path: dir },
      { cmd: "removeProject", localId: "lp_local" },
      { cmd: "reloadConfig" },
      { cmd: "reloadAccounts" },
      { cmd: "runtimeCheck" },
      { cmd: "runtimeUpdate", runtime: "claude-code" },
      { cmd: "appUpdateHold", drain: false },
      { cmd: "appUpdateRelease", holdId: randomUUID() },
      { cmd: "runsFromFolder", folder: dir },
      { cmd: "shutdown" },
    ];
    const client = authenticatedControlRequest(owner);
    const stale = authenticatedControlRequest({ control: () => initial });
    const service = authenticatedControlRequest({
      control: () => ({ ...active, kind: "service-control-v1" }),
    });
    active = { ...initial, token: synthetic().token, generation: 2 };
    for (const command of commands) {
      await expect(stale(sock, command)).rejects.toThrow("runtime control unavailable");
      await expect(service(sock, command)).rejects.toThrow("runtime control unavailable");
      await expect(client(sock, command)).resolves.toEqual({ operation: command.cmd });
    }
    expect(dispatched).toEqual(commands);
  });
  it("keeps the verified instance from status and refuses to target its successor", async () => {
    const value = synthetic();
    const authority = { control: () => value };
    const calls: string[] = [];
    runtime = new ControlSocketServer(
      sock,
      async (req) => {
        calls.push(req.cmd);
        return { paired: false };
      },
      undefined,
      authority,
    );
    await runtime.listen();
    const { instanceId, result } = await authenticatedControlStatus(authority, sock);
    expect(result).toEqual({ paired: false });
    const pinned = authenticatedControlRequest({ ...authority, instanceId });
    await expect(pinned(sock, { cmd: "status" })).resolves.toEqual({ paired: false });
    await runtime.close();
    await runtime.listen();
    await expect(pinned(sock, { cmd: "shutdown" })).rejects.toThrow("runtime control unavailable");
    expect(calls).toEqual(["status", "status"]);
  });
  it("uses fixed client errors for a locked, missing or malformed credential and private application failures", async () => {
    const control = synthetic();
    const calls: string[] = [];
    runtime = new ControlSocketServer(
      sock,
      async (req) => {
        calls.push(req.cmd);
        throw Error(join(dir, "sensitive"));
      },
      undefined,
      { control: () => control },
    );
    await runtime.listen();
    for (const source of [
      () => null,
      () => ({ ...control, token: "invalid" }),
      () => {
        throw Error(join(dir, "private"));
      },
    ]) {
      await expect(
        authenticatedControlRequest({ control: source })(sock, { cmd: "status" }),
      ).rejects.toMatchObject({ message: "runtime control unavailable" });
    }
    await expect(
      authenticatedControlRequest({ control: () => control })(sock, { cmd: "status" }),
    ).rejects.toMatchObject({ message: "runtime request failed" });
    expect(calls).toEqual(["status"]);
  });
});

describe("one private local owner", () => {
  it("uses exactly the daemon's endpoint with real status calls across two separate installs", async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "ocw-second-")));
    const firstPath = controlSocketPath(dir);
    const secondPath = controlSocketPath(other);
    expect(firstPath).toBe(daemonSocketPath(dir));
    expect(secondPath).toBe(daemonSocketPath(other));
    expect(secondPath).not.toBe(firstPath);
    const otherControl = synthetic();
    const otherAuthority = { control: () => otherControl };
    const first = new ControlSocketServer(
      firstPath,
      async () => ({ paired: true }),
      undefined,
      ownerAuthority,
    );
    const second = new ControlSocketServer(
      secondPath,
      async () => ({ paired: false }),
      undefined,
      otherAuthority,
    );
    try {
      await Promise.all([first.listen(), second.listen()]);
      await expect(controlRequest(firstPath, { cmd: "status" })).resolves.toEqual({ paired: true });
      await expect(controlRequest(secondPath, { cmd: "status" })).rejects.toThrow(
        "runtime control unavailable",
      );
      await expect(
        authenticatedControlRequest(otherAuthority)(secondPath, { cmd: "status" }),
      ).resolves.toEqual({ paired: false });
    } finally {
      await Promise.all([first.close(), second.close()]);
      rmSync(other, { recursive: true, force: true });
    }
  });
  it("keeps pipe names local, stable and installation/account-specific", () => {
    const digest = (s: string) => createHash("sha256").update(s).digest("hex");
    const address = (installation: string, account = "alpha") =>
      localControlAddress({ platform: "win32", installation, account }, digest);
    const first = address("C:\\Users\\Alpha\\.ocw");
    expect(first).toMatch(/^\\\\\.\\pipe\\ocw-runtime-[a-f0-9]{64}$/);
    expect(address("c:\\users\\alpha\\.OCW", "ALPHA")).toBe(first);
    expect(address("C:\\Users\\Alpha\\.ocw", "beta")).not.toBe(first);
    expect(address("D:\\Users\\Alpha\\.ocw")).not.toBe(first);
    expect(() => address("\\\\remote\\share")).toThrow();
    expect(() => address("C:\\Users\\..\\Other")).toThrow();
    expect(() => address("C:\\Users\\Alias.")).toThrow();
  });
  if (process.platform !== "win32") {
    it("withholds arguments and never retries when a private endpoint fails the listener proof", async () => {
      const control = {
        kind: "desktop-control-v1" as const,
        installationId: randomUUID(),
        generation: 1,
        token: randomBytes(32).toString("hex"),
      };
      const received: Record<string, unknown>[] = [];
      await serve((req) => {
        received.push(req);
        return `${JSON.stringify({ id: req.id, ok: true, result: true })}\n`;
      });
      const client = authenticatedControlRequest({ control: () => control });
      await expect(
        client(sock, { cmd: "addProject", path: join(dir, "synthetic-project") }),
      ).rejects.toBeInstanceOf(ControlError);
      expect(received).toHaveLength(1);
      expect(JSON.stringify(received).includes("synthetic-project")).toBe(false);
      expect(JSON.stringify(received).includes(control.token)).toBe(false);
    });
    it("never sends a request through a link or a group-readable endpoint", async () => {
      let seen = 0;
      await serve((req) => {
        seen++;
        return `${JSON.stringify({ id: req.id, ok: true, result: { paired: true } })}\n`;
      });
      const link = join(dir, "alias.sock");
      symlinkSync(sock, link);
      await expect(controlRequest(link, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
      chmodSync(sock, 0o660);
      await expect(controlRequest(sock, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
      chmodSync(sock, 0o600);
      chmodSync(dir, 0o750);
      await expect(controlRequest(sock, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
      expect(seen).toBe(0);
    });
    it("refuses a prebound private socket with no owner witness", async () => {
      let contacted = false;
      server = createServer((socket) => {
        contacted = true;
        socket.end('{"ok":true,"result":{"paired":true}}\n');
      });
      await new Promise<void>((resolve) => server!.listen(sock, resolve));
      chmodSync(sock, 0o600);
      await expect(controlRequest(sock, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
      expect(contacted).toBe(false);
    });
    it("rejects an uncorrelated status response", async () => {
      await serve(() => `${JSON.stringify({ ok: true, result: { paired: true } })}\n`);
      await expect(controlRequest(sock, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
    });
    it("rejects an invalid control address before trying a network socket", async () => {
      for (const address of ["127.0.0.1:3999", "3999", "relative.sock", join(dir, "a".repeat(108))])
        await expect(controlRequest(address, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
    });
  }
});

describe("controlRequest", () => {
  if (process.platform !== "win32") {
    it("stops before sending a project path when a server cannot complete the greeting", async () => {
      let greetings = 0;
      let command = false;
      await serve((request) => {
        greetings++;
        command ||= JSON.stringify(request).includes(dir) || "cmd" in request;
        return `${JSON.stringify({ ok: false, error: "unavailable" })}\n`;
      });
      await expect(
        controlRequest(sock, { cmd: "addProject", path: join(dir, "fixture") }),
      ).rejects.toBeInstanceOf(ControlError);
      expect(greetings).toBe(1);
      expect(command).toBe(false);
    });
  }
  it("delivers only the validated command to the handler and resolves its correlated result", async () => {
    let seen: Record<string, unknown> = {};
    runtime = new ControlSocketServer(
      sock,
      async (req) => {
        seen = req;
        return { paired: true, connected: false };
      },
      undefined,
      ownerAuthority,
    );
    await runtime.listen();
    await expect(controlRequest(sock, { cmd: "status" })).resolves.toEqual({
      paired: true,
      connected: false,
    });
    expect(seen).toEqual({ cmd: "status" });
  });

  it("reports a signed refusal without the daemon's private error message", async () => {
    runtime = new ControlSocketServer(
      sock,
      async () => {
        throw new Error("path does not exist");
      },
      undefined,
      ownerAuthority,
    );
    await runtime.listen();
    await expect(controlRequest(sock, { cmd: "addProject", path: "/nope" })).rejects.toThrow(
      "runtime request failed",
    );
  });

  it("reports a missing daemon clearly", async () => {
    await expect(controlRequest(sock, { cmd: "status" })).rejects.toThrow("runtime is not running");
  });

  it("times out on a silent daemon", async () => {
    runtime = new ControlSocketServer(
      sock,
      async (_req, signal) =>
        new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
      undefined,
      ownerAuthority,
    );
    await runtime.listen();
    await expect(controlRequest(sock, { cmd: "status" }, 100)).rejects.toBeInstanceOf(ControlError);
  });

  if (process.platform !== "win32") {
    it("rejects malformed responses", async () => {
      await serve(() => "not json\n");
      await expect(controlRequest(sock, { cmd: "listProjects" })).rejects.toThrow(
        "runtime control unavailable",
      );
    });
  } else {
    it("refuses a prebound Windows pipe without the exact protected logon ACL", async () => {
      let sent = false;
      server = createServer((client) => {
        client.on("data", () => {
          sent = true;
        });
      });
      await new Promise<void>((resolve) => server!.listen(sock, resolve));
      await expect(controlRequest(sock, { cmd: "status" })).rejects.toBeInstanceOf(ControlError);
      expect(sent).toBe(false);
    });
  }
});

function editorGesture() {
  const api = "https://local.example.test/api/v1";
  const source = { ...ownerAuthority, instanceId: randomUUID() };
  const owner = {
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    deviceId: randomUUID(),
    generation: 1,
  };
  const viewer = { organizationId: owner.organizationId, userId: owner.ownerUserId, sessionId: randomUUID() };
  const challenge = { operationId: randomUUID(), challengeId: randomUUID(), expiresAt: Date.now() + 10_000 };
  const operation: LocalEditorOperation = {
    operationId: challenge.operationId,
    kind: "editorOpen",
    editor: "vscode",
    sessionId: randomUUID(),
    checkoutGeneration: randomUUID(),
    path: "docs/Sample 文.md",
    selectionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const signal = new AbortController();
  const send = () =>
    requestDesktopEditor(source, sock, api, owner, viewer, challenge, operation, signal.signal);
  return { source, api, owner, viewer, challenge, operation, signal, send };
}

describe("desktop editor caller", () => {
  it("pins the operation, login and owner through the authenticated listener without sharing the login", async () => {
    const g = editorGesture();
    const seen: ControlCommand[] = [];
    const handler = async (cmd: ControlCommand) => {
      seen.push(cmd);
      if (cmd.cmd !== "sessionEditor") throw Error("wrong command");
      return { status: cmd.kind === "editorAvailability" ? "available" : "opened" };
    };
    runtime = ControlSocketServer.daemon(sock, g.source, { management: handler, tools: vi.fn() });
    await runtime.listen();
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(await g.send()).toEqual({ status: "opened" });
    expect(seen).toEqual([
      {
        cmd: "sessionEditor",
        ...g.operation,
        ...g.owner,
        ...g.challenge,
        instanceId: g.source.instanceId,
        workspaceHash: hash(new URL(g.api).origin),
        viewerDigest: hash(
          JSON.stringify([
            "ocw.session.editor.viewer.v1",
            g.operation.operationId,
            workspaceViewerKey(g.viewer),
          ]),
        ),
      },
    ]);
    expect(JSON.stringify(seen)).not.toContain(g.viewer.sessionId);
    const check = editorGesture();
    check.source.instanceId = g.source.instanceId;
    check.operation.kind = "editorAvailability";
    expect(await check.send()).toEqual({ status: "available" });
    expect(seen).toHaveLength(2);
  });
  it("keeps a signed availability check separate from prompt receipts and open results", async () => {
    const check = editorGesture();
    check.operation.kind = "editorAvailability";
    const launch = vi.fn();
    const replies = [
      {
        type: "prompt.origin.receipt",
        accepted: true,
        challengeId: check.challenge.challengeId,
        operationId: check.operation.operationId,
      },
      { status: "opened" },
      { status: "available" },
    ];
    const management = vi.fn(async (cmd: ControlCommand) => {
      if (cmd.cmd !== "sessionEditor") throw Error("Wrong command");
      if (cmd.kind === "editorOpen") launch();
      return replies.shift();
    });
    runtime = ControlSocketServer.daemon(sock, check.source, { management, tools: vi.fn() });
    await runtime.listen();
    for (const status of ["unavailable", "unavailable", "available"]) {
      expect(await check.send()).toEqual({ status });
      const next = editorGesture();
      Object.assign(check.challenge, next.challenge);
      check.operation.operationId = check.challenge.operationId;
    }
    expect(management).toHaveBeenCalledTimes(3);
    expect(launch).not.toHaveBeenCalled();
  });
  it("rejects a different viewer, stale pairing, wrong operation, stale instance and extra fields", async () => {
    const g = editorGesture();
    const handler = vi.fn(async () => ({ status: "opened" }));
    runtime = ControlSocketServer.daemon(sock, g.source, { management: handler, tools: vi.fn() });
    await runtime.listen();
    for (const change of [
      { viewer: { ...g.viewer, userId: randomUUID() } },
      { viewer: { ...g.viewer, organizationId: randomUUID() } },
      { operation: { ...g.operation, operationId: randomUUID() } },
      { operation: { ...g.operation, url: "file:///sample" } },
      { challenge: { ...g.challenge, expiresAt: Date.now() - 1 } },
      { challenge: { ...g.challenge, expiresAt: Date.now() + 90_000 } },
      { source: { ...g.source, instanceId: randomUUID() } },
      { source: { ...g.source, control: synthetic } },
      { source: { ...g.source, control: () => ({ ...current, kind: "service-control-v1" as const }) } },
    ]) {
      const x = { ...g, ...change };
      expect(
        await requestDesktopEditor(
          x.source,
          sock,
          x.api,
          x.owner,
          x.viewer,
          x.challenge,
          x.operation,
          x.signal.signal,
        ),
      ).toEqual({ status: "unavailable" });
    }
    g.signal.abort();
    expect(await g.send()).toEqual({ status: "unavailable" });
    expect(handler).not.toHaveBeenCalled();
  });
  it("keeps malformed, mismatched, canceled and rotated answers unavailable without retries", async () => {
    const g = editorGesture();
    const handler = vi.fn<() => Promise<unknown>>();
    runtime = ControlSocketServer.daemon(sock, g.source, { management: handler, tools: vi.fn() });
    await runtime.listen();
    const attempts = [
      async () => ({ status: "available" }),
      async () => ({ status: "opened", target: dir }),
      async () => ({ ok: true }),
      async () => null,
      async () => {
        throw Error(dir);
      },
      async () => ({ status: "unavailable" }),
      async () => {
        current = { ...current, generation: current.generation + 1, token: synthetic().token };
        return { status: "opened" };
      },
      async () => {
        g.signal.abort();
        return { status: "opened" };
      },
    ];
    for (const reply of attempts) {
      handler.mockImplementationOnce(reply);
      const fresh = editorGesture();
      Object.assign(g.operation, fresh.operation);
      Object.assign(g.challenge, fresh.challenge);
      expect(await g.send()).toEqual({ status: "unavailable" });
    }
    expect(handler).toHaveBeenCalledTimes(attempts.length);
  });
});
