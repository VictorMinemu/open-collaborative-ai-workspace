// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_CONTROL_PENDING,
  LOCAL_CONTROL_PROOF_MS,
  LOCAL_CONTROL_RECENT_IDS,
  LOCAL_CONTROL_REQUEST_BYTES,
  LocalControlCommand,
  LocalControlInput,
  LocalControlOutput,
} from "./local-control";
import { controlExchange, controlListener, type LocalControlCredential } from "./local-control-proof";

const commands: LocalControlCommand[] = [
  { cmd: "status" },
  { cmd: "suspend", instanceId: randomUUID(), issuedAt: Date.now() },
  { cmd: "resume", instanceId: randomUUID(), issuedAt: Date.now() },
  {
    cmd: "confirmPromptOrigin",
    instanceId: randomUUID(),
    workspaceHash: "a".repeat(64),
    deviceId: randomUUID(),
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    generation: 1,
    challengeId: randomUUID(),
    operationId: randomUUID(),
    expiresAt: Date.now() + 50_000,
  },
  {
    cmd: "sessionEditor",
    kind: "editorAvailability",
    editor: "cursor",
    instanceId: randomUUID(),
    workspaceHash: "a".repeat(64),
    viewerDigest: "b".repeat(64),
    deviceId: randomUUID(),
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    generation: 1,
    challengeId: randomUUID(),
    operationId: randomUUID(),
    sessionId: randomUUID(),
    checkoutGeneration: randomUUID(),
    path: "docs/overview.md",
    selectionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    expiresAt: Date.now() + 20_000,
  },
  { cmd: "listProjects" },
  { cmd: "addProject", path: "synthetic-project", name: "one" },
  { cmd: "offerFolder", path: "synthetic-folder" },
  { cmd: "removeProject", localId: "lp_synthetic" },
  { cmd: "reloadConfig" },
  { cmd: "reloadAccounts" },
  { cmd: "runtimeCheck" },
  { cmd: "runtimeUpdate", runtime: "codex" },
  { cmd: "appUpdateHold", drain: true },
  { cmd: "appUpdateRelease", holdId: randomUUID() },
  { cmd: "runsFromFolder", folder: resolve("synthetic-folder") },
  { cmd: "shutdown" },
  { cmd: "shutdown", holdId: randomUUID() },
];
const credential = (): LocalControlCredential => ({
  kind: "desktop-control-v1",
  installationId: randomUUID(),
  generation: 1,
  token: randomBytes(32).toString("hex"),
});
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const encode = (line: string) => Buffer.from(line, "utf8");
const invalid = { ok: false, error: "invalid request" };
function fixture() {
  let key: LocalControlCredential | null = credential();
  const authority = { control: () => key };
  const handler = vi.fn(
    async (_command: LocalControlCommand, _signal: AbortSignal): Promise<unknown> => ({ live: true }),
  );
  const listener = controlListener(authority, handler);
  function begin(command: LocalControlCommand = { cmd: "status" }, timeout = 5000) {
    const message = controlExchange(authority, command, timeout);
    const connection = new AbortController();
    const send = (data: Buffer) => listener.handle(data, connection.signal);
    const open = () => send(encode(message.first));
    const authorize = async () => {
      const challenge = await open();
      const step = message.read(bytes(challenge));
      if (!("next" in step)) throw Error("missing challenge");
      return encode(step.next);
    };
    const reply = async () => send(await authorize());
    return { connection, send, open, authorize, reply, message };
  }
  return {
    authority,
    handler,
    listener,
    begin,
    key: () => key!,
    rotate: (next: LocalControlCredential | null) => {
      key = next;
    },
  };
}
afterEach(() => vi.restoreAllMocks());

describe.each(commands)("management proof for $cmd", (command) => {
  it("accepts exactly one answer and refuses role, installation, generation and key confusion", async () => {
    const { key, listener, handler, begin } = fixture();
    for (const change of [
      { kind: "service-control-v1" as const },
      { generation: 2 },
      { installationId: randomUUID() },
      { token: credential().token },
    ]) {
      const client = controlExchange({ control: () => ({ ...key(), ...change }) }, command, 5000);
      const result = await listener.handle(encode(client.first), new AbortController().signal);
      expect(result).toEqual(invalid);
    }
    expect(handler).not.toHaveBeenCalled();
    const call = begin(command);
    const reply = await call.reply();
    const received = call.message.read(bytes(reply));
    expect(received).toMatchObject({
      answer: { ok: true, result: { live: true }, instanceId: listener.instanceId, id: expect.any(String) },
    });
    expect(() => call.message.read(bytes(reply))).toThrow("runtime control unavailable");
    expect(handler).toHaveBeenCalledExactlyOnceWith(command, expect.any(AbortSignal));
  });
  it("requires an exact signed id and direction on success and refusal", async () => {
    const { begin, handler } = fixture();
    for (const fail of [false, true]) {
      for (const changed of [
        { id: undefined },
        { id: randomUUID() },
        { tag: "0".repeat(64) },
        { direction: "client" },
        { replyDigest: "f".repeat(64) },
      ]) {
        if (fail) handler.mockRejectedValueOnce(new Error("private detail"));
        const call = begin(command);
        const reply = await call.reply();
        expect(reply).toMatchObject({ type: "reply", body: { ok: !fail } });
        expect(() => call.message.read(bytes({ ...reply, ...changed }))).toThrow(
          "runtime control unavailable",
        );
      }
    }
  });
  it("never dispatches an unsigned body or a crossed challenge", async () => {
    const { begin, handler } = fixture();
    for (const changes of [
      { tag: "0".repeat(64) },
      { id: undefined },
      { direction: "server" },
      { body: { cmd: "status", token: "synthetic" } },
    ]) {
      const call = begin(command);
      const authorized = await call.authorize();
      const frame = LocalControlInput.parse(JSON.parse(authorized.toString()));
      await expect(call.send(bytes({ ...frame, ...changes }))).resolves.toEqual(invalid);
      await expect(call.send(authorized)).resolves.toEqual(invalid);
    }
    const left = begin(command),
      right = begin(command);
    const proof = await left.authorize();
    await right.open();
    await expect(right.send(proof)).resolves.toEqual(invalid);
    expect(handler).not.toHaveBeenCalled();
  });
});

it("excludes tool grants, folder authority, embedded ids and malformed management arguments", () => {
  const invalid = [
    ..."browserCall sessionToolCall sessionToolList workspaceToolList workspaceToolCall folder.read folder.authorize"
      .split(" ")
      .map((cmd) => ({ cmd })),
    { cmd: "status", id: randomUUID() },
    { cmd: "status", token: "synthetic" },
    ...["suspend", "resume"].flatMap((cmd) => [
      { cmd },
      { cmd, issuedAt: Date.now() },
      { cmd, instanceId: randomUUID() },
      { cmd, instanceId: "unknown", issuedAt: Date.now() },
      { cmd, instanceId: randomUUID(), issuedAt: 0 },
      { cmd, instanceId: randomUUID(), issuedAt: 1.5 },
      { cmd, instanceId: randomUUID(), issuedAt: Number.MAX_SAFE_INTEGER + 1 },
      { cmd, instanceId: randomUUID(), issuedAt: Date.now(), id: randomUUID() },
      { cmd, instanceId: randomUUID(), issuedAt: Date.now(), queued: true },
    ]),
    { cmd: "reloadAccounts", value: "x" },
    { cmd: "appUpdateRelease", holdId: "x" },
    { cmd: "shutdown", holdId: "x" },
    { cmd: "shutdown", holdId: randomUUID(), grant: true },
    { cmd: "runtimeUpdate", runtime: "arbitrary" },
    { cmd: "addProject", path: "project\0name" },
    { cmd: "addProject", path: "x".repeat(4097) },
    { cmd: "offerFolder", path: "folder\0name" },
    { cmd: "offerFolder", path: "x".repeat(4097) },
    { cmd: "addProject", path: "ok", name: "invalid\nname" },
    { cmd: "removeProject", localId: "" },
    { cmd: "runsFromFolder", folder: "relative" },
  ];
  expect(
    invalid.filter((entry) => LocalControlCommand.safeParse(entry).success).map((entry) => entry.cmd),
  ).toEqual([]);
  expect(new Set(LocalControlCommand.options.map((o) => o.shape.cmd.value))).toEqual(
    new Set(commands.map((o) => o.cmd)),
  );
});

it("bounds pending connections, frees disconnected peers and retains used ids until expiry", async () => {
  const { begin, handler } = fixture();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const clients = Array.from({ length: LOCAL_CONTROL_PENDING }, () => begin());
  for (const c of clients) await expect(c.open()).resolves.toMatchObject({ type: "challenge" });
  await expect(begin().open()).resolves.toEqual(invalid);
  const retired = clients[0]!;
  retired.connection.abort();
  const fresh = begin();
  await expect(fresh.open()).resolves.toMatchObject({ type: "challenge" });
  fresh.connection.abort();
  for (const c of clients) c.connection.abort();
  for (let i = LOCAL_CONTROL_PENDING + 1; i < LOCAL_CONTROL_RECENT_IDS; i++) {
    const next = begin();
    const answer = await next.open();
    if (!("type" in answer) || answer.type !== "challenge") throw Error("early refusal");
    next.connection.abort();
  }
  await expect(begin().open()).resolves.toEqual(invalid);
  now.mockReturnValue(1_000_000 + LOCAL_CONTROL_PROOF_MS);
  await expect(begin().open()).resolves.toMatchObject({ type: "challenge" });
  expect(handler).not.toHaveBeenCalled();
});
it("consumes timed-out and disconnected challenges with no replay, including on new connections", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const { begin, handler, listener } = fixture();
  for (const disconnect of [true, false]) {
    const call = begin();
    const request = await call.authorize();
    if (disconnect) call.connection.abort();
    else now.mockReturnValue(1_000_000 + LOCAL_CONTROL_PROOF_MS);
    await expect(call.send(request)).resolves.toEqual(invalid);
    for (const payload of [encode(call.message.first), request])
      await expect(listener.handle(payload, new AbortController().signal)).resolves.toEqual(invalid);
  }
  expect(handler).not.toHaveBeenCalled();
});
it("rejects malformed, noncanonical, duplicate, oversized and unsupported frames with no effects", async () => {
  const { begin, handler, listener } = fixture();
  const text = begin().message.first;
  const frame = LocalControlInput.parse(JSON.parse(text));
  for (const data of [
    Buffer.from([0xff]),
    encode(`\ufeff${text}`),
    encode(`${text} `),
    encode(`{"id":"other",${text.slice(1)}`),
    Buffer.alloc(LOCAL_CONTROL_REQUEST_BYTES + 1, 32),
    bytes({ ...frame, extra: 1 }),
    bytes({ ...frame, context: { ...frame.context, version: 2 } }),
  ]) {
    await expect(listener.handle(data, new AbortController().signal)).resolves.toEqual(invalid);
  }
  expect(handler).not.toHaveBeenCalled();
});
it("retires a previous generation after rotation and refuses role or installation changes in place", async () => {
  const { begin, key, rotate, handler } = fixture();
  const previous = key();
  const inFlight = begin();
  const proof = await inFlight.authorize();
  const next = { ...previous, generation: 2, token: credential().token };
  rotate(next);
  await expect(inFlight.send(proof)).resolves.toEqual(invalid);
  await expect(begin().reply()).resolves.toMatchObject({ body: { ok: true } });
  for (const other of [
    previous,
    { ...next, kind: "service-control-v1" as const },
    { ...next, installationId: randomUUID() },
  ]) {
    rotate(other);
    await expect(begin().open()).resolves.toEqual(invalid);
  }
  expect(handler).toHaveBeenCalledTimes(1);
});
it("rejects lock or rotation during an asynchronous operation and before accepting its answer", async () => {
  for (const timing of ["server", "client"]) {
    const { begin, key, rotate, handler } = fixture();
    const call = begin();
    const retire = () => rotate({ ...key(), generation: 2, token: credential().token });
    if (timing === "server")
      handler.mockImplementationOnce(async () => {
        retire();
        return { live: true };
      });
    const result = await call.reply();
    if (timing === "server") expect(result).toEqual(invalid);
    else retire();
    expect(() => call.message.read(bytes(result))).toThrow("runtime control unavailable");
    rotate(null);
    expect(() => begin()).toThrow("runtime control unavailable");
  }
});
it("returns a fixed signed refusal for private fields or errors and preserves an ordinary status", async () => {
  const { begin, handler, key } = fixture();
  for (const value of [
    { control: { token: key().token } },
    { nested: [{ privateKey: "synthetic" }] },
    { folderSecret: "synthetic" },
    { authorization: "synthetic" },
    { device_token: "synthetic" },
  ]) {
    handler.mockResolvedValueOnce(value);
    const call = begin();
    const result = await call.reply();
    expect(JSON.stringify(result).includes("synthetic")).toBe(false);
    expect(call.message.read(bytes(result))).toMatchObject({
      answer: { ok: false, error: "runtime request failed" },
    });
  }
  handler.mockRejectedValueOnce(new Error("private detail"));
  const failed = begin();
  const encoded = bytes(await failed.reply());
  expect(encoded.includes("private detail")).toBe(false);
  expect(failed.message.read(encoded)).toMatchObject({
    answer: { ok: false, error: "runtime request failed" },
  });
  const ok = begin();
  expect(LocalControlOutput.parse(await ok.reply())).toMatchObject({
    body: { ok: true, result: { live: true } },
  });
});
