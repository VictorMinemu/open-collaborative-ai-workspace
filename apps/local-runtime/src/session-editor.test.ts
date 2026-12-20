import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalControlCommand } from "@ocw/contracts";
import { SessionEditorClaimFrame } from "@ocw/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { authenticatedControlRequest, requestDesktopEditor } from "../../desktop/src/main/control-client.js";
import { ControlSocketServer, controlSocketPath, ToolRequestSchema } from "./control-socket.js";
import { DeviceLink } from "./device-link.js";
import { nativeEditorQualifier, packagedEditorQualifier } from "./native-editor.js";
import {
  type EditorContext,
  type EditorQualifier,
  type EditorRegistration,
  editorFileUri,
  SessionEditor,
} from "./session-editor.js";
import { SessionInventory } from "./session-inventory.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

let root: string;
let file: string;
let inventory: SessionInventory;
const path = "docs/Review 文 #%25.md";
const workspace = "https://desk.example.test";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const owner = {
  organizationId: randomUUID(),
  ownerUserId: randomUUID(),
  generation: 1,
  deviceId: randomUUID(),
};
const instanceId = randomUUID();
const command = () => ({
  cmd: "sessionEditor" as const,
  instanceId,
  workspaceHash: hash(workspace),
  ...owner,
  sessionId: randomUUID(),
  checkoutGeneration: inventory.generation,
  operationId: randomUUID(),
  challengeId: randomUUID(),
  kind: "editorOpen" as const,
  editor: "vscode" as const,
  path,
  viewerDigest: hash(randomUUID()),
  expiresAt: Date.now() + 10_000,
  selectionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
});
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-ed-")));
  mkdirSync(join(root, "docs"));
  file = join(root, path);
  writeFileSync(file, "synthetic local content");
  inventory = new SessionInventory(root, { revision: { kind: "non_git" }, assertCurrent: async () => {} });
});
afterEach(() => {
  inventory.retire();
  rmSync(root, { recursive: true, force: true });
});

it("accepts an exact session editor gesture only as protected desktop management", async () => {
  const request = command();
  expect(LocalControlCommand.safeParse(request).success).toBe(true);
  for (const invalid of [
    { id: randomUUID() },
    { path: "../other" },
    { path: "bad\nname" },
    { path: "file:///local" },
    { path: "docs/.env" },
    { path: "docs/con.txt" },
    { path: "docs\\alias" },
    { uri: "vscode://file/example" },
    { executable: "app" },
    { editor: "other" },
    { kind: "open" },
    { checkoutGeneration: undefined },
    { viewerDigest: "" },
    { token: "e".repeat(64) },
  ])
    expect(LocalControlCommand.safeParse({ ...request, ...invalid }).success).toBe(false);
  expect(ToolRequestSchema.safeParse(request).success).toBe(false);
  let service = false;
  const token = randomBytes(32).toString("hex");
  const installationId = randomUUID();
  const authority = {
    instanceId,
    control: () => ({
      kind: service ? ("service-control-v1" as const) : ("desktop-control-v1" as const),
      token,
      installationId,
      generation: 1,
    }),
  };
  const endpoint = controlSocketPath(root);
  const handler = vi.fn(async () => ({ status: "available" }));
  const tools = vi.fn();
  const listener = ControlSocketServer.daemon(endpoint, authority, { management: handler, tools });
  try {
    await listener.listen();
    const call = authenticatedControlRequest(authority);
    await expect(call(endpoint, { ...request, instanceId: randomUUID() })).rejects.toThrow();
    service = true;
    await expect(call(endpoint, request)).rejects.toThrow();
    service = false;
    expect(handler).not.toHaveBeenCalled();
    expect(tools).not.toHaveBeenCalled();
    await expect(call(endpoint, { ...request, kind: "editorAvailability" })).resolves.toEqual({
      status: "available",
    });
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    await listener.close();
  }
});

async function context(editor: "vscode" | "cursor" = "vscode") {
  const request = { ...command(), editor };
  const selection = await inventory.lookup(
    { kind: "search", prefix: "docs/" },
    new AbortController().signal,
    () => true,
  );
  if (!selection.ok || !selection.files[0]) throw Error("Missing inventory fixture");
  const selected = selection.files[0];
  request.selectionExpiresAt = selected.expiresAt;
  const signal = new AbortController(),
    connection = new AbortController();
  let live = true;
  const open = vi.fn(async (_args: readonly [string]) => true);
  const registration: EditorRegistration = {
    application: editor,
    scheme: editor,
    identity: Symbol(),
    current: () => true,
    open,
  };
  const qualify = vi.fn<EditorQualifier>(async () => registration);
  const service = new SessionEditor(qualify);
  const sent = Promise.withResolvers<SessionEditorClaimFrame>();
  const send = vi.fn((frame: SessionEditorClaimFrame) => {
    sent.resolve(frame);
    return true;
  });
  const env: EditorContext = {
    root,
    inventory,
    serverUrl: workspace,
    recovery: owner,
    instanceId,
    current: () => live,
    signal: signal.signal,
    connection: connection.signal,
    send,
  };
  const approve = (claim: SessionEditorClaimFrame) => {
    service.receipt({ ...claim, type: "session.editor.receipt", accepted: true }, connection.signal);
  };
  return {
    service,
    request,
    env,
    connection,
    signal,
    approve,
    open,
    sent,
    send,
    selected,
    registration,
    qualify,
    retire: () => {
      live = false;
    },
  };
}

function nativeFixture() {
  const identity = hash("disposable registration");
  const bridge = {
    inspect: vi.fn(async (): Promise<string | null> => identity),
    current: vi.fn(() => true),
    open: vi.fn(async () => true),
  };
  return { identity, bridge };
}

it("leaves editor qualification disabled in an ordinary source build", () => {
  expect(packagedEditorQualifier()).toBeUndefined();
});

it("keeps unqualified native registrations out of every packaged target", async () => {
  const packaging = (await import(new URL("../scripts/build-editor.mjs", import.meta.url).href)) as {
    editorTargets(platform: string, arch: string): unknown[];
    signedEditorMetadata(out: string, artifact: { signed: boolean }): unknown;
  };
  for (const platform of ["darwin", "win32", "linux"])
    for (const arch of ["arm64", "x64"]) expect(packaging.editorTargets(platform, arch)).toEqual([]);
  expect(() => packaging.signedEditorMetadata(root, { signed: false })).toThrow("Unsigned editor bridge");
});

for (const editor of ["vscode", "cursor"] as const) {
  it(`pins the native registration through the confirmed ${editor} handoff`, async () => {
    const c = await context(editor);
    const { identity, bridge } = nativeFixture();
    c.qualify.mockImplementation(nativeEditorQualifier([editor], bridge));
    const opening = c.service.request(c.request, c.env);
    const claim = SessionEditorClaimFrame.parse(await Promise.race([c.sent.promise, opening]));
    expect(bridge.inspect).toHaveBeenCalledExactlyOnceWith(editor);
    expect(bridge.open).not.toHaveBeenCalled();
    expect(JSON.stringify(claim)).not.toContain(identity);
    c.approve(claim);
    expect(await opening).toEqual({ status: "opened" });
    expect(bridge.inspect).toHaveBeenCalledTimes(2);
    expect(bridge.open).toHaveBeenCalledExactlyOnceWith(editor, identity, editorFileUri(editor, file));
  });
}

it("keeps native registration checks separate from permission to open a file", async () => {
  const { bridge } = nativeFixture();
  const qualify = nativeEditorQualifier(["vscode"], bridge);
  const c = await context();
  c.qualify.mockImplementation(qualify);
  const offered = c.service.request({ ...c.request, kind: "editorAvailability" }, c.env);
  c.approve(SessionEditorClaimFrame.parse(await Promise.race([c.sent.promise, offered])));
  expect(await offered).toEqual({ status: "available" });
  expect(await qualify("cursor", c.signal.signal)).toBeNull();
  expect(bridge.inspect).toHaveBeenCalledTimes(2);
  expect(bridge.open).not.toHaveBeenCalled();
});

it("withdraws a native registration on replacement, cancellation or uncertain replies", async () => {
  const { bridge } = nativeFixture();
  const qualify = nativeEditorQualifier(["vscode"], bridge);
  const c = await context();
  c.qualify.mockImplementation(qualify);
  const opening = c.service.request(c.request, c.env);
  const claim = SessionEditorClaimFrame.parse(await Promise.race([c.sent.promise, opening]));
  bridge.inspect.mockResolvedValueOnce(hash("replacement"));
  c.approve(claim);
  expect(await opening).toEqual({ status: "unavailable" });
  const signal = c.signal.signal;
  bridge.inspect.mockResolvedValueOnce(null).mockResolvedValueOnce("incomplete");
  expect(await qualify("vscode", signal)).toBeNull();
  expect(await qualify("vscode", signal)).toBeNull();
  const registration = await qualify("vscode", signal);
  expect(registration?.current()).toBe(true);
  bridge.current.mockReturnValueOnce(false);
  expect(registration?.current()).toBe(false);
  expect(registration?.current()).toBe(false);
  const next = await qualify("vscode", signal);
  c.signal.abort();
  expect(await next?.open([editorFileUri("vscode", file)])).toBe(false);
  expect(bridge.open).not.toHaveBeenCalled();
});

it("never retries a declined native registration or opens a different destination", async () => {
  const { bridge } = nativeFixture();
  const qualify = nativeEditorQualifier(["vscode"], bridge);
  const signal = new AbortController().signal;
  const first = await qualify("vscode", signal);
  expect(await first?.open([editorFileUri("cursor", file)])).toBe(false);
  expect(bridge.open).not.toHaveBeenCalled();
  const second = await qualify("vscode", signal);
  bridge.open.mockResolvedValueOnce(false);
  expect(await second?.open([editorFileUri("vscode", file)])).toBe(false);
  expect(await second?.open([editorFileUri("vscode", file)])).toBe(false);
  expect(bridge.open).toHaveBeenCalledOnce();
});

it("encodes the exact two scheme destinations, reserved characters and Windows drives", () => {
  expect(editorFileUri("vscode", "/working/a 文 #?%:().md", "linux")).toBe(
    "vscode://file/working/a%20%E6%96%87%20%23%3F%25%3A%28%29.md",
  );
  expect(editorFileUri("cursor", "C:\\Team A\\文 #%.md", "win32")).toBe(
    "cursor://file/C:/Team%20A/%E6%96%87%20%23%25.md",
  );
  for (const invalid of ["x.txt", "/a/../x", "/a/./x", "/a//b", "/a\n.md", "//server/a", "/bad\u2028file"]) {
    expect(() => editorFileUri("vscode", invalid, "darwin")).toThrow();
  }
  expect(() => editorFileUri("cursor", "\\\\share\\file", "win32")).toThrow();
});

for (const editor of ["vscode", "cursor"] as const) {
  it(`opens only one confirmed current file in ${editor}`, async () => {
    const c = await context(editor);
    const pending = c.service.request(c.request, c.env);
    const frame = await c.sent.promise;
    expect(frame).toEqual({
      type: "session.editor.claim",
      kind: c.request.kind,
      editor,
      sessionId: c.request.sessionId,
      challengeId: c.request.challengeId,
      operationId: c.request.operationId,
      checkoutGeneration: inventory.generation,
      viewerDigest: c.request.viewerDigest,
      selectionDigest: hash(
        JSON.stringify([
          "ocw.session.editor.file.v1",
          c.request.operationId,
          c.request.sessionId,
          inventory.generation,
          path,
          c.selected.identity,
          c.selected.expiresAt,
        ]),
      ),
    });
    expect(c.open).not.toHaveBeenCalled();
    expect(await c.service.request(c.request, c.env)).toEqual({ status: "unavailable" });
    expect(await c.service.request({ ...c.request, challengeId: randomUUID() }, c.env)).toEqual({
      status: "unavailable",
    });
    c.approve(frame);
    expect(await pending).toEqual({ status: "opened" });
    c.approve(frame);
    expect(await c.service.request(c.request, c.env)).toEqual({ status: "unavailable" });
    expect(c.open).toHaveBeenCalledExactlyOnceWith([editorFileUri(editor, file)]);
    expect(c.send).toHaveBeenCalledTimes(1);
  });
}

it("never launches from eligibility and refuses a switched or missing handler", async () => {
  const c = await context();
  const pending = c.service.request({ ...c.request, kind: "editorAvailability" }, c.env);
  c.approve(await c.sent.promise);
  expect(await pending).toEqual({ status: "available" });
  expect(c.open).not.toHaveBeenCalled();
  const swapped = await context();
  const opening = swapped.service.request(swapped.request, swapped.env);
  const claim = await swapped.sent.promise;
  swapped.qualify.mockResolvedValue({ ...swapped.registration, identity: Symbol() });
  swapped.approve(claim);
  expect(await opening).toEqual({ status: "unavailable" });
  expect(swapped.open).not.toHaveBeenCalled();
  for (const replacement of [
    null,
    { application: "cursor" as const },
    { scheme: "cursor" as const },
    { current: () => false },
  ]) {
    const d = await context();
    d.qualify.mockResolvedValue(replacement ? { ...d.registration, ...replacement } : null);
    expect(await d.service.request(d.request, d.env)).toEqual({ status: "unavailable" });
    expect(d.send).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  }
});

it("refuses a mismatched workspace, requester, pairing, expired proof or lost checkout before a claim", async () => {
  const c = await context();
  for (const mismatch of [
    { workspaceHash: hash("other") },
    { organizationId: randomUUID() },
    { ownerUserId: randomUUID() },
    { deviceId: randomUUID() },
    { generation: 2 },
    { instanceId: randomUUID() },
    { checkoutGeneration: randomUUID() },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 60_000 },
    { selectionExpiresAt: new Date(0).toISOString() },
    { path: "../docs/other" },
    { path: "docs/absent.md" },
  ])
    expect(
      await c.service.request(
        { ...c.request, ...mismatch, operationId: randomUUID(), challengeId: randomUUID() },
        c.env,
      ),
    ).toEqual({ status: "unavailable" });
  c.retire();
  expect(await c.service.request(c.request, c.env)).toEqual({ status: "unavailable" });
  expect(c.send).not.toHaveBeenCalled();
  expect(c.open).not.toHaveBeenCalled();
});

it("rechecks identity and parents after the receipt and after the last handler check", async () => {
  const c = await context();
  const pending = c.service.request(c.request, c.env);
  const claim = await c.sent.promise;
  c.qualify.mockImplementationOnce(async () => {
    renameSync(file, join(root, "prior.md"));
    writeFileSync(file, "synthetic local content");
    return c.registration;
  });
  c.approve(claim);
  expect(await pending).toEqual({ status: "unavailable" });
  expect(c.open).not.toHaveBeenCalled();
  const d = await context();
  const second = d.service.request(d.request, d.env);
  const frame = await d.sent.promise;
  renameSync(join(root, "docs"), join(root, "other"));
  symlinkSync(join(root, "other"), join(root, "docs"), "dir");
  d.approve(frame);
  expect(await second).toEqual({ status: "unavailable" });
  expect(d.open).not.toHaveBeenCalled();
});

it("cancels on loss of supervision, connection, live lease or caller and returns only fixed results", async () => {
  for (const fail of ["owner", "connection", "caller", "error"] as const) {
    const c = await context();
    const pending = c.service.request(c.request, c.env);
    const claim = await c.sent.promise;
    if (fail === "owner") c.retire();
    else if (fail === "connection") c.connection.abort();
    else if (fail === "caller") c.signal.abort();
    else c.qualify.mockRejectedValueOnce(new Error(file));
    c.approve(claim);
    expect(await pending).toEqual({ status: "unavailable" });
    expect(c.open).not.toHaveBeenCalled();
  }
});

it("forgets missing, late, crossed, forged and negative receipts without trying another claim", async () => {
  for (const change of [
    { accepted: false },
    { kind: "editorAvailability" as const },
    { editor: "cursor" as const },
    { sessionId: randomUUID() },
    { checkoutGeneration: randomUUID() },
    { operationId: randomUUID() },
    { viewerDigest: hash(randomUUID()) },
    { selectionDigest: hash(randomUUID()) },
  ]) {
    const c = await context();
    const pending = c.service.request(c.request, c.env);
    const claim = await c.sent.promise;
    c.service.receipt(
      { ...claim, type: "session.editor.receipt", accepted: true, ...change },
      c.connection.signal,
    );
    c.approve(claim);
    expect(await pending).toEqual({ status: "unavailable" });
    expect(c.open).not.toHaveBeenCalled();
    expect(c.send).toHaveBeenCalledTimes(1);
  }
  const c = await context();
  const pending = c.service.request({ ...c.request, expiresAt: Date.now() + 400 }, c.env);
  const claim = await c.sent.promise;
  c.service.receipt(
    { ...claim, type: "session.editor.receipt", accepted: true },
    new AbortController().signal,
  );
  c.approve({ ...claim, challengeId: randomUUID() });
  expect(await pending).toEqual({ status: "unavailable" });
  c.approve(claim);
  expect(c.send).toHaveBeenCalledTimes(1);
  expect(c.open).not.toHaveBeenCalled();
});

it.each(["vscode", "cursor"] as const)(
  "requires a resumed editor socket and independent authenticated management request for each %s launch",
  async (editor) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let link: DeviceLink | undefined;
    let listener: ControlSocketServer | undefined;
    try {
      await once(wss, "listening");
      const address = wss.address();
      if (!address || typeof address === "string") throw Error("Missing loopback fixture");
      const url = `http://127.0.0.1:${address.port}`;
      const fixture = await signedDeviceFixture(url);
      const { deviceId, organizationId, ownerUserId, generation } = fixture.binding;
      const recovery = { deviceId, organizationId, ownerUserId, generation };
      const viewer = { sessionId: randomUUID(), organizationId, userId: ownerUserId };
      const claims: SessionEditorClaimFrame[] = [];
      let offer = true;
      let accept = true;
      let socket: WebSocket | undefined;
      wss.on("connection", (ws, req) => {
        const admit = fixture.prove(ws, req);
        ws.once("message", (bytes) => {
          admit(JSON.parse(String(bytes)));
          socket = ws;
          ws.on("message", (raw) => {
            const frame = JSON.parse(String(raw));
            if (frame.type === "hello")
              ws.send(
                JSON.stringify({
                  type: "welcome",
                  deviceId,
                  organizationId,
                  resume: 1,
                  eventReceipts: 1,
                  checkout: 1,
                  sessionFiles: 1,
                  ...(accept ? { sessionEditor: 1 } : {}),
                }),
              );
            else if (frame.type === "resume") ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
            else if (frame.type === "session.editor.claim") claims.push(SessionEditorClaimFrame.parse(frame));
          });
        });
      });
      const c = await context(editor);
      const received = vi.fn();
      const afterIgnored = Promise.withResolvers<void>();
      const device = new DeviceLink({
        url: `ws://127.0.0.1:${address.port}/runtime/ws`,
        getSignedCredential: fixture.credential,
        onOpenFrames: () => [
          {
            type: "hello",
            protocolVersion: 1,
            device: { host: "desktop", platform: "darwin", name: "Local" },
            checkout: 1,
            sessionFiles: 1,
            ...(offer ? { sessionEditor: 1 as const } : {}),
            runtimes: [],
            sessions: [],
          },
        ],
        onCommand: vi.fn(),
        onServerFrame: (frame) => {
          if (frame.type === "projects.ack") afterIgnored.resolve();
          if (frame.type === "session.editor.receipt") {
            received(frame);
            c.service.receipt(frame, device.editorConnection);
          }
        },
        heartbeatMs: 60_000,
        backoffMinMs: 20,
        backoffMaxMs: 50,
      });
      link = device;
      const credential = {
        kind: "desktop-control-v1" as const,
        installationId: randomUUID(),
        generation: 1,
        token: randomBytes(32).toString("hex"),
      };
      const source = { instanceId, control: () => credential };
      const endpoint = controlSocketPath(root);
      listener = ControlSocketServer.daemon(endpoint, source, {
        tools: vi.fn(),
        management: async (cmd, signal) => {
          const connection = device.editorConnection;
          if (cmd.cmd !== "sessionEditor" || !connection) return { status: "unavailable" };
          return c.service.request(cmd, {
            ...c.env,
            serverUrl: url,
            recovery,
            signal,
            connection,
            current: () => connection === device.editorConnection,
            send: (frame) => device.sendEditorClaim(frame, connection),
          });
        },
      });
      await listener.listen();
      const request = () => {
        const operationId = randomUUID();
        return requestDesktopEditor(
          source,
          endpoint,
          url,
          recovery,
          viewer,
          {
            challengeId: randomUUID(),
            operationId,
            expiresAt: Date.now() + 8_000,
          },
          {
            operationId,
            kind: "editorOpen",
            editor,
            sessionId: c.request.sessionId,
            checkoutGeneration: inventory.generation,
            path,
            selectionExpiresAt: c.selected.expiresAt,
          },
          new AbortController().signal,
        );
      };
      expect(await request()).toEqual({ status: "unavailable" });
      device.start();
      await vi.waitFor(() => expect(device.connected).toBe(true));
      const first = device.editorConnection;
      expect(first).toBeInstanceOf(AbortSignal);
      if (!first) throw Error("No negotiated editor connection");
      const deliver = (frame: unknown) => socket?.send(JSON.stringify(frame));
      const next = async (index: number) => {
        const result = request();
        await vi.waitFor(() => expect(claims).toHaveLength(index + 1));
        const frame = claims[index];
        if (!frame) throw Error("Missing claim");
        return { result, frame, receipt: { ...frame, type: "session.editor.receipt", accepted: true } };
      };
      const wrong = await next(0);
      deliver({ ...wrong.receipt, type: "session.editor.claim" });
      deliver({
        type: "prompt.origin.receipt",
        challengeId: wrong.frame.challengeId,
        operationId: wrong.frame.operationId,
        accepted: true,
      });
      deliver({ ...wrong.receipt, path });
      deliver({ ...wrong.receipt, kind: "editorAvailability" });
      deliver(wrong.receipt);
      expect(await wrong.result).toEqual({ status: "unavailable" });
      expect(c.open).not.toHaveBeenCalled();
      const one = await next(1);
      expect(JSON.stringify(one.frame)).not.toContain(path);
      expect(JSON.stringify(one.frame)).not.toContain(viewer.sessionId);
      deliver(one.receipt);
      deliver(one.receipt);
      expect(await one.result).toEqual({ status: "opened" });
      expect(c.open).toHaveBeenCalledExactlyOnceWith([editorFileUri(editor, file)]);
      const interrupted = await next(2);
      accept = false;
      socket?.terminate();
      expect(await interrupted.result).toEqual({ status: "unavailable" });
      expect(first.aborted).toBe(true);
      device.send(interrupted.frame);
      expect(device.queuedFrames).toBe(0);
      await vi.waitFor(() => expect(device.connected).toBe(true));
      expect(device.editorConnection).toBeUndefined();
      expect(await request()).toEqual({ status: "unavailable" });
      const before = received.mock.calls.length;
      deliver(interrupted.receipt);
      deliver({ type: "projects.ack", projects: [] });
      await afterIgnored.promise;
      expect(received).toHaveBeenCalledTimes(before);
      const reconnect = async () => {
        const prior = socket;
        socket?.terminate();
        await vi.waitFor(() => expect(device.connected && socket !== prior).toBe(true));
      };
      accept = true;
      offer = false;
      await reconnect();
      expect(device.editorConnection).toBeUndefined();
      offer = true;
      await reconnect();
      expect(device.editorConnection).not.toBe(first);
      expect(device.sendEditorClaim(one.frame, first)).toBe(false);
      const draining = await next(3);
      const last = device.editorConnection;
      deliver(interrupted.receipt);
      device.beginShutdown();
      expect(last?.aborted).toBe(true);
      expect(await draining.result).toEqual({ status: "unavailable" });
      deliver(draining.receipt);
      device.send(draining.frame);
      expect(device.queuedFrames).toBe(0);
      expect(claims).toHaveLength(4);
      expect(c.open).toHaveBeenCalledTimes(1);
    } finally {
      await listener?.close();
      await link?.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  },
  15_000,
);

it("releases an interrupted registration lookup and refuses its late answer", async () => {
  const c = await context();
  const delayed = Promise.withResolvers<EditorRegistration>();
  c.qualify.mockReturnValueOnce(delayed.promise);
  const pending = c.service.request(c.request, c.env);
  expect(c.qualify).toHaveBeenCalledTimes(1);
  c.signal.abort();
  const outcome = await Promise.race([
    pending,
    new Promise((resolve) => setImmediate(() => resolve("late"))),
  ]);
  delayed.resolve(c.registration);
  expect(outcome).toEqual({ status: "unavailable" });
  expect(c.send).not.toHaveBeenCalled();
  expect(c.open).not.toHaveBeenCalled();
  const d = { ...c.request, challengeId: randomUUID(), operationId: randomUUID() };
  const next = c.service.request(d, { ...c.env, signal: new AbortController().signal });
  c.approve(await c.sent.promise);
  expect(await next).toEqual({ status: "opened" });
  expect(c.send).toHaveBeenCalledTimes(1);
  expect(c.open).toHaveBeenCalledTimes(1);
});

it("pins the first native registration identity even if the provider updates the same record", async () => {
  const c = await context();
  const pending = c.service.request(c.request, c.env);
  const frame = await c.sent.promise;
  Object.assign(c.registration, { identity: Symbol() });
  c.approve(frame);
  expect(await pending).toEqual({ status: "unavailable" });
  expect(c.open).not.toHaveBeenCalled();
});
