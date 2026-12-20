import { readFileSync } from "node:fs";
import * as contracts from "@ocw/contracts";
import * as protocol from "@ocw/protocol";
import { expect, expectTypeOf, it } from "vitest";

// Literal synthetic wire samples keep the prior peer independent of today's serializers.
const sessionId = "ed2bd248-2a97-4d52-849d-75d327a77744";
const requestId = "281ef7f1-2b98-4da0-aec4-24a226cece8a";
const hello = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Legacy peer", platform: "linux" },
  runtimes: [{ id: "claude-code", installed: true, version: null, loggedIn: true }],
};
const welcome = {
  type: "welcome",
  deviceId: "bb94c368-85c0-47c1-9865-6d1a0b5b692d",
  organizationId: "0f83fc7e-831f-493b-a1b0-1ee531487da3",
};

it("publishes the same named validators and inferred frame types as contracts", () => {
  expect(protocol.DEVICE_LINK_PROTOCOL_VERSION).toBe(1);
  expect(protocol.DeviceToServerFrame).toBe(contracts.DeviceToServerFrame);
  expect(protocol.ServerToDeviceFrame).toBe(contracts.ServerToDeviceFrame);
  expect(protocol.CommandFrame).toBe(contracts.CommandFrame);
  expect(protocol.DrainAckFrame).toBe(contracts.DrainAckFrame);
  expect(protocol.SessionEvent).toBe(contracts.SessionEvent);
  expect(protocol.RuntimeInfo).toBe(contracts.RuntimeInfo);
  expectTypeOf<protocol.DeviceToServerFrame>().toEqualTypeOf<contracts.DeviceToServerFrame>();
  expectTypeOf<protocol.ServerToDeviceFrame>().toEqualTypeOf<contracts.ServerToDeviceFrame>();
  expectTypeOf<protocol.SessionEvent>().toEqualTypeOf<contracts.SessionEvent>();
});

it.each([
  hello,
  { type: "heartbeat" },
  { type: "event", sessionId, event: { type: "session.state", status: "idle" } },
  { type: "ack", commandId: "command-1" },
  { ...hello, sessions: [sessionId], runtimes: [{ ...hello.runtimes[0], steer: 1 }] },
  { type: "event", sessionId, localSeq: 27, event: { type: "session.state", status: "completed" } },
  { type: "drain", requestId },
])("accepts device $type only on the upstream channel (sample $#)", (frame) => {
  expect(protocol.DeviceToServerFrame.parse(frame)).toStrictEqual(frame);
  expect(protocol.ServerToDeviceFrame.safeParse(frame).success).toBe(false);
});

it.each([
  welcome,
  { type: "command", id: "command-1", kind: "session.stop", sessionId },
  { ...welcome, drain: 1 },
  { type: "drain.ack", requestId },
])("accepts server $type only on the downstream channel (sample $#)", (frame) => {
  expect(protocol.ServerToDeviceFrame.parse(frame)).toStrictEqual(frame);
  expect(protocol.DeviceToServerFrame.safeParse(frame).success).toBe(false);
});

it("keeps a legacy welcome free of implied capabilities and rejects unsupported proof frames", () => {
  expect(protocol.ServerToDeviceFrame.parse(welcome)).toStrictEqual(welcome);
  expect(protocol.ServerToDeviceFrame.safeParse({ ...welcome, drain: 2 }).success).toBe(false);
  expect(protocol.ServerToDeviceFrame.safeParse({ type: "challenge", version: 99 }).success).toBe(false);
  expect(protocol.DeviceToServerFrame.safeParse({ type: "proof", version: 99 }).success).toBe(false);
  expect(protocol.HelloFrame.safeParse({ ...hello, protocolVersion: "1" }).success).toBe(false);
});

it("ships the Apache license used by the shared schemas", () => {
  expect(readFileSync(new URL("../LICENSE", import.meta.url), "utf8")).toBe(
    readFileSync(new URL("../../contracts/LICENSE", import.meta.url), "utf8"),
  );
});

const artifactOffer = {
  checkout: 1,
  resume: 1,
  eventReceipts: 1,
  sessionFiles: 1,
  sessionArtifacts: 1,
} as const;
const artifactHello = { ...hello, ...artifactOffer };
const artifactWelcome = { ...welcome, ...artifactOffer };
const publication = () => ({
  type: "command",
  id: requestId,
  sessionId,
  kind: "session.artifact.publish",
  payload: {
    transferId: requestId,
    sessionId,
    selectionIdentity: "a".repeat(43),
    checkoutGeneration: "978e174d-aba3-4bd6-83e9-42eb6b2b56d0",
    policyRevision: 7,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  },
});

it("preserves a separate artifact offer in both directions and rejects unsupported versions", () => {
  expect(protocol.DeviceToServerFrame.parse(artifactHello)).toStrictEqual(artifactHello);
  expect(protocol.ServerToDeviceFrame.parse(artifactWelcome)).toStrictEqual(artifactWelcome);
  for (const sessionArtifacts of [0, 2, true, "1", null, { version: 1 }]) {
    expect(protocol.HelloFrame.safeParse({ ...artifactHello, sessionArtifacts }).success).toBe(false);
    expect(protocol.ServerToDeviceFrame.safeParse({ ...artifactWelcome, sessionArtifacts }).success).toBe(
      false,
    );
  }
});

it("accepts only the server's bounded publication command and keeps creation server-owned", () => {
  const command = publication();
  expect(protocol.CommandFrame.safeParse(command).success).toBe(true);
  expect(protocol.ServerToDeviceFrame.parse(command)).toStrictEqual(command);
  expect(protocol.DeviceToServerFrame.safeParse(command).success).toBe(false);
  const event = { type: "artifact.created", sessionId, artifactId: requestId };
  const entry = protocol.SESSION_EVENT_PROTOCOL["artifact.created"];
  expect(entry.schema.safeParse(event).success).toBe(true);
  expect(entry.audience).toBe("artifact-readers");
  expect(entry.direction).toBe("api-to-member");
  expect(protocol.SessionEvent.safeParse(event).success).toBe(false);
  for (const invalid of [event, { type: "event", sessionId, localSeq: 1, event }]) {
    expect(protocol.DeviceToServerFrame.safeParse(invalid).success).toBe(false);
    expect(protocol.ServerToDeviceFrame.safeParse(invalid).success).toBe(false);
  }
});

it("leaves the legacy file path and prompt attachment capability independent", () => {
  for (const kind of ["session.file.read", "session.file.write"]) {
    const command = {
      type: "command",
      kind,
      id: requestId,
      sessionId,
      payload:
        kind === "session.file.read"
          ? { path: "output.txt", maxBytes: 100 }
          : { path: "output.txt", sizeBytes: 1, sha256: null, overwrite: false },
    };
    expect(protocol.ServerToDeviceFrame.parse(command)).toStrictEqual(command);
  }
  for (const legacy of [
    hello,
    { ...hello, promptFiles: 1 },
    { ...hello, sessionFiles: 1, promptFileRefs: 1 },
  ]) {
    expect(protocol.HelloFrame.parse(legacy)).toStrictEqual(legacy);
  }
});

it("requires both peers to negotiate the signed Files channel before decoding publication", () => {
  const command = publication();
  expect(protocol.SessionArtifactPublishPayload).toBe(contracts.SessionArtifactPublishPayload);
  expect(protocol.SessionArtifactAck).toBe(contracts.SessionArtifactAck);
  expect(protocol.DEVICE_SESSION_ARTIFACTS_VERSION).toBe(1);
  expect(protocol.decodeSessionArtifactCommand(artifactHello, artifactWelcome, command)).toStrictEqual(
    command,
  );
  expect(protocol.decodeSessionArtifactCommand(hello, artifactWelcome, command)).toBeNull();
  expect(protocol.decodeSessionArtifactCommand(artifactHello, welcome, command)).toBeNull();
  for (const key of Object.keys(artifactOffer)) {
    expect(
      protocol.decodeSessionArtifactCommand({ ...artifactHello, [key]: undefined }, artifactWelcome, command),
    ).toBeNull();
    expect(
      protocol.decodeSessionArtifactCommand(artifactHello, { ...artifactWelcome, [key]: undefined }, command),
    ).toBeNull();
  }
  expect(
    protocol.decodeSessionArtifactCommand(
      { ...artifactHello, protocolVersion: 99 },
      artifactWelcome,
      command,
    ),
  ).toBeNull();
  expect(protocol.decodeSessionArtifactCommand(artifactWelcome, artifactHello, command)).toBeNull();
  expect(
    protocol.decodeSessionArtifactCommand(artifactHello, artifactWelcome, { ...command, kind: "prompt" }),
  ).toBeNull();
});

it("refuses unbound, stale or expanded durable frames without an untyped payload fallback", () => {
  const command = publication();
  const { payload } = command;
  for (const bad of [
    { ...command, id: sessionId },
    { ...command, sessionId: requestId },
    { ...command, payload: undefined },
    { ...command, payload: null },
    ...[
      { transferId: sessionId },
      { sessionId: requestId },
      { checkoutGeneration: "missing" },
      { selectionIdentity: "short" },
      { selectionIdentity: "*".repeat(43) },
      { policyRevision: 0 },
      { policyRevision: 1.5 },
      { policyRevision: 2 ** 32 },
      { expiresAt: "tomorrow" },
      { expiresAt: new Date(Date.now() - 1000).toISOString() },
      { expiresAt: new Date(Date.now() + 86400000).toISOString() },
      { url: "hidden" },
      { headers: {} },
      { path: "relative.txt" },
      { bytes: [1] },
      { handle: "a".repeat(100) },
      { recipientIds: [sessionId] },
      { token: "invalid" },
      { commandId: requestId },
    ].map((extra) => ({ ...command, payload: { ...payload, ...extra } })),
  ]) {
    expect(protocol.CommandFrame.safeParse(bad).success).toBe(false);
    expect(protocol.ServerToDeviceFrame.safeParse(bad).success).toBe(false);
    expect(protocol.decodeSessionArtifactCommand(artifactHello, artifactWelcome, bad)).toBeNull();
  }
  expect(
    protocol.decodeSessionArtifactCommand(artifactHello, artifactWelcome, { ...command, path: "extra" }),
  ).toBeNull();
});
