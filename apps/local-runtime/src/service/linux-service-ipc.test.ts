// The transport here is memory only. The synchronous client consumes a
// synthetic response. Replay each exact request through the async dispatcher
// and compare the two encodings before relying on the result.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { DeviceGrantRecoveryRequest, DeviceProofChallenge } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { ServiceControlRecordSchema } from "../control-secret.js";
import { ServiceKeyStateSchema } from "../device-key-store.js";
import { openDeviceSigner } from "../device-signer.js";
import type { createLinuxDeviceProvider } from "./linux-device-provider.js";
import {
  createLinuxServiceClient,
  createLinuxServiceDispatcher,
  LINUX_FRAME_LIMIT,
  type LinuxServiceBinding,
} from "./linux-service-ipc.js";

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
const denied = "Protected service channel unavailable";
// A regression should report a boolean rather than dumping a private frame.
function refused(work: Promise<unknown>) {
  return work.then(
    () => false,
    (error) => error instanceof Error && error.message === denied,
  );
}

function installation(): LinuxServiceBinding {
  return {
    context: {
      manager: "systemd-system",
      account: "runtime",
      uid: 1023,
      clientId: "ocw-runtime",
      origin: "https://workspace.example",
      reference: randomUUID(),
    },
    installationId: randomUUID(),
    channelId: randomUUID(),
    generation: 1,
    closureSha256: digest(random()),
  };
}

async function fixture() {
  const binding = installation();
  const { context } = binding;
  const { manager, uid, account } = context;
  const profile = {
    manager,
    account,
    uid,
    kind: "systemd-encrypted" as const,
    isolation: "restricted-helper" as const,
  };
  async function makeKey() {
    const pair = generateKeyPairSync("ed25519");
    const publicKey = pair.publicKey.export({ format: "jwk" }).x!;
    const fingerprint = digest(Buffer.from(publicKey, "base64url"));
    const signer = await openDeviceSigner({ load: async () => pair.privateKey }, fingerprint, context);
    return { id: randomUUID(), publicKey, fingerprint, signer };
  }
  const active = await makeKey();
  const pending = await makeKey();
  const receipt: DeviceGrantRecoveryRequest = {
    deviceId: randomUUID(),
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    approvalId: randomUUID(),
    generation: 1,
    clientId: context.clientId,
    fingerprint: active.fingerprint,
  };
  const state = ServiceKeyStateSchema.parse({
    context,
    kind: profile.kind,
    revision: randomUUID(),
    active: { id: active.id, fingerprint: active.fingerprint, generation: 1, recovery: receipt },
    pending: {
      id: pending.id,
      fingerprint: pending.fingerprint,
      generation: 2,
      recovery: { ...receipt, fingerprint: pending.fingerprint, generation: 2 },
    },
  });
  const control = ServiceControlRecordSchema.parse({
    revision: randomUUID(),
    scope: digest(random()),
    credential: {
      kind: "service-control-v1",
      generation: 1,
      installationId: randomUUID(),
      token: digest(random()),
    },
  });
  const provider: ReturnType<typeof createLinuxDeviceProvider> = {
    attest: async () => profile,
    keyStatus: async () => "present",
    read: async () => state,
    create: async () => pending.signer,
    open: async (_, id) => (id === active.id ? active.signer : pending.signer),
    authorize: (_, id, fp) => [active, pending].some((k) => k.id === id && k.fingerprint === fp),
    replace: async (_, expected) => expected === state.revision,
    readControl: async () => control,
    authorizeControl: (scope, rev) => scope === control.scope && rev === control.revision,
    replaceControl: async (_, expected) => expected === control.revision,
  };
  const { approvalId, ...identity } = receipt;
  const header = {
    ...identity,
    origin: context.origin,
    version: 1 as const,
    algorithm: "Ed25519" as const,
    audience: "ocw-device" as const,
    nonce: random(),
    challengeId: randomUUID(),
    expiresAt: Date.now() + 30_000,
  };
  const jwt = [random(), random(), random()].join(".");
  const proofs = {
    enrollment: { ...header, purpose: "upgrade", generation: 1, approvalId },
    recovery: { ...header, purpose: "recovery", approvalId },
    exchange: { ...header, purpose: "exchange" },
    socket: {
      ...header,
      purpose: "socket",
      protocolVersion: 1,
      connectionId: randomUUID(),
      jwtDigest: digest(jwt),
    },
    rotation: {
      ...header,
      purpose: "rotation",
      nextGeneration: 2,
      oldFingerprint: active.fingerprint,
      fingerprint: pending.fingerprint,
    },
  } as const satisfies Record<string, DeviceProofChallenge>;
  return { binding, context, profile, active, pending, state, provider, control, proofs, jwt };
}

function answer(bytes: Buffer, result: unknown) {
  const { call, ...header } = JSON.parse(bytes.toString("utf8"));
  return encode({ ...header, requestSha256: digest(bytes), op: call.op, result });
}

it("round trips every typed operation, both rotation roles and separate control records", async () => {
  const f = await fixture();
  const { context, active, pending, control, state, proofs } = f;
  const dispatch = createLinuxServiceDispatcher(f.binding, f.provider, () => true);
  const publicSlot = (slot: typeof active) => ({ publicKey: slot.publicKey, fingerprint: slot.fingerprint });
  const answers: unknown[] = [
    f.profile,
    "present",
    state,
    publicSlot(pending),
    { ...publicSlot(active), revision: state.revision },
    { ...publicSlot(pending), revision: state.revision },
    true,
    active.signer.signEnrollment(proofs.enrollment),
    active.signer.signRecovery(proofs.recovery),
    active.signer.signExchange(proofs.exchange),
    active.signer.signSocket(proofs.socket, f.jwt),
    active.signer.signRotation(proofs.rotation, "current"),
    pending.signer.signRotation(proofs.rotation, "candidate"),
    false,
    true,
    control,
    true,
    true,
  ];
  const frames: Array<[Buffer, Buffer]> = [];
  const client = createLinuxServiceClient(f.binding, (frame) => {
    const reply = answer(frame, answers.shift());
    frames.push([frame, reply]);
    return reply;
  });
  await client.attest();
  await client.keyStatus();
  await client.read(context);
  await client.create(context, pending.id);
  const current = await client.open(context, active.id, active.fingerprint);
  const next = await client.open(context, pending.id, pending.fingerprint);
  expect(client.authorize(context, active.id, active.fingerprint)).toBe(true);
  current.signEnrollment(proofs.enrollment);
  current.signRecovery(proofs.recovery);
  current.signExchange(proofs.exchange, 1);
  current.signSocket(proofs.socket, f.jwt);
  current.signRotation(proofs.rotation, "current");
  next.signRotation(proofs.rotation, "candidate");
  const updated = { ...state, revision: randomUUID() };
  expect(await client.replace(context, randomUUID(), updated)).toBe(false);
  expect(await client.replace(context, state.revision, updated)).toBe(true);
  await client.readControl(control.scope);
  expect(client.authorizeControl(control.scope, control.revision)).toBe(true);
  expect(
    await client.replaceControl(control.scope, control.revision, { ...control, revision: randomUUID() }),
  ).toBe(true);
  expect(answers.length).toBe(0);
  for (const [request, expected] of frames) {
    expect(request.length <= LINUX_FRAME_LIMIT).toBe(true);
    expect(request.includes("nowMs")).toBe(false);
    expect((await dispatch(request)).equals(expected)).toBe(true);
  }
});

function capture(binding: LinuxServiceBinding) {
  let request: Buffer | undefined;
  const client = createLinuxServiceClient(binding, (frame) => {
    request = frame;
    throw new Error("synthetic private diagnostic");
  });
  return { client, frame: () => request! };
}

it("rejects malformed or unrecognized frames and permanently retires a channel after rejection", async () => {
  const f = await fixture();
  const probe = capture(f.binding);
  expect(await refused(probe.client.attest())).toBe(true);
  const valid = probe.frame();
  const parsed = JSON.parse(valid.toString("utf8"));
  const dispatcher = () => createLinuxServiceDispatcher(f.binding, f.provider, () => true);
  expect(LINUX_FRAME_LIMIT <= 64 * 1024).toBe(true);
  for (const bad of [
    Buffer.alloc(0),
    Buffer.alloc(LINUX_FRAME_LIMIT + 1),
    Buffer.from([0xff]),
    Buffer.concat([valid, Buffer.from(" ")]),
    Buffer.from(valid.toString("utf8").replace("{", '{"seq":1,')),
    encode({ ...parsed, deadline: 1 }),
    encode({ ...parsed, deadline: Number.MAX_SAFE_INTEGER }),
    encode({ ...parsed, seq: 2 }),
    encode({ ...parsed, channelId: randomUUID() }),
    encode({ ...parsed, call: { op: "bootstrap" } }),
    encode({ ...parsed, call: { op: "sign", data: random() } }),
    encode({ ...parsed, call: { op: "attest", nowMs: 1 } }),
  ]) {
    const dispatch = dispatcher();
    expect(await refused(dispatch(bad))).toBe(true);
    expect(await refused(dispatch(valid))).toBe(true);
  }
  const dispatch = dispatcher();
  expect((await dispatch(valid)).length > 0).toBe(true);
  expect(await refused(dispatch(valid))).toBe(true);
});

it("rejects a stale scope, sequence, proof or response before another exchange", async () => {
  const f = await fixture();
  for (const alter of [
    { seq: 2 },
    { channelId: randomUUID() },
    { requestSha256: digest(random()) },
    { op: "read" },
    { result: { ...f.profile, uid: 1 } },
    { result: { ...f.profile, extra: random() } },
  ]) {
    const exchange = vi.fn((frame: Buffer) =>
      encode({ ...JSON.parse(answer(frame, f.profile).toString("utf8")), ...alter }),
    );
    const client = createLinuxServiceClient(f.binding, exchange);
    expect(await refused(client.attest())).toBe(true);
    expect(await refused(client.attest())).toBe(true);
    expect(exchange.mock.calls.length).toBe(1);
  }
  const exchange = vi.fn(() => Buffer.alloc(0));
  const client = createLinuxServiceClient(f.binding, exchange);
  expect(await refused(client.read({ ...f.context, reference: randomUUID() }))).toBe(true);
  expect(exchange.mock.calls.length).toBe(0);
});

it("rechecks live operation rights through the final response and suppresses pending work after an overlap", async () => {
  const f = await fixture();
  const probe = capture(f.binding);
  await probe.client.attest().catch(() => undefined);
  let live = true;
  const service = createLinuxServiceDispatcher(f.binding, f.provider, () => live);
  const pending = service(probe.frame());
  live = false;
  expect(await refused(pending)).toBe(true);
  live = true;
  expect(await refused(service(probe.frame()))).toBe(true);
  const concurrent = createLinuxServiceDispatcher(f.binding, f.provider, () => true);
  const replies = await Promise.allSettled([concurrent(probe.frame()), concurrent(probe.frame())]);
  expect(replies.every((result) => result.status === "rejected")).toBe(true);
});

it("pins the entire deployment and refuses a result for a different credential scope", async () => {
  const f = await fixture();
  const probe = capture(f.binding);
  await probe.client.attest().catch(() => undefined);
  for (const mismatch of [
    { installationId: randomUUID() },
    { generation: 2 },
    { channelId: randomUUID() },
    { closureSha256: digest(random()) },
    { context: { ...f.context, origin: "https://another.example" } },
  ]) {
    const dispatcher = createLinuxServiceDispatcher({ ...f.binding, ...mismatch }, f.provider, () => true);
    expect(await refused(dispatcher(probe.frame()))).toBe(true);
  }
  const client = createLinuxServiceClient(f.binding, (frame) => answer(frame, f.control));
  expect(await refused(client.readControl(digest(random())))).toBe(true);
});

it("refuses a prior revision, a mismatched proof and a signature on a staged slot", async () => {
  const f = await fixture();
  const frames: Buffer[] = [];
  const { id, publicKey, fingerprint } = f.active;
  const client = createLinuxServiceClient(f.binding, (frame) => {
    frames.push(frame);
    return answer(
      frame,
      frames.length === 1
        ? { publicKey, fingerprint, revision: f.state.revision }
        : f.active.signer.signExchange({ ...f.proofs.exchange, challengeId: randomUUID() }),
    );
  });
  const opened = await client.open(f.context, id, fingerprint);
  expect(() => opened.signExchange(f.proofs.exchange)).toThrow(denied);
  const dispatcher = createLinuxServiceDispatcher(f.binding, f.provider, () => true);
  await dispatcher(frames[0]!);
  f.state.revision = randomUUID();
  expect(await refused(dispatcher(frames[1]!))).toBe(true);
  const exchange = vi.fn((frame: Buffer) => answer(frame, { publicKey, fingerprint }));
  const candidate = await createLinuxServiceClient(f.binding, exchange).create(f.context, id);
  expect(() => candidate.signExchange(f.proofs.exchange)).toThrow(denied);
  expect(exchange.mock.calls.length).toBe(1);
});

it("never starts a write after the policy check has consumed the caller's deadline", async () => {
  const f = await fixture();
  const probe = capture(f.binding);
  const next = { ...f.state, revision: randomUUID() };
  await probe.client.replace(f.context, f.state.revision, next).catch(() => undefined);
  const replace = vi.spyOn(f.provider, "replace");
  const late = process.hrtime.bigint() + 3_000_000_000n;
  const clock = vi.spyOn(process.hrtime, "bigint");
  try {
    const dispatcher = createLinuxServiceDispatcher(f.binding, f.provider, () => {
      clock.mockReturnValue(late);
      return true;
    });
    expect(await refused(dispatcher(probe.frame()))).toBe(true);
    expect(replace.mock.calls.length).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

it("never replays a replacement when authority ends after the commit but before acknowledgement", async () => {
  const f = await fixture();
  let current = f.state;
  let live = true;
  let writes = 0;
  const provider = {
    ...f.provider,
    read: async () => current,
    async replace(_: LinuxServiceBinding["context"], expected: string | null, next: typeof current) {
      if (expected !== current.revision) return false;
      writes++;
      current = next;
      live = false;
      return true;
    },
  };
  const next = { ...current, revision: randomUUID() };
  const lost = capture(f.binding);
  await lost.client.replace(f.context, current.revision, next).catch(() => undefined);
  const dispatcher = createLinuxServiceDispatcher(f.binding, provider, () => live);
  expect(await refused(dispatcher(lost.frame()))).toBe(true);
  const restart = { ...f.binding, channelId: randomUUID() };
  const reopened = capture(restart);
  await reopened.client.read(f.context).catch(() => undefined);
  const fresh = createLinuxServiceDispatcher(restart, provider, () => true);
  expect((await fresh(reopened.frame())).equals(answer(reopened.frame(), next))).toBe(true);
  expect(writes).toBe(1);
});

it("withholds a control record or proof retired during the operation", async () => {
  const f = await fixture();
  const control = capture(f.binding);
  await control.client.readControl(f.control.scope).catch(() => undefined);
  const retired = createLinuxServiceDispatcher(
    f.binding,
    { ...f.provider, authorizeControl: () => false },
    () => true,
  );
  expect(await refused(retired(control.frame()))).toBe(true);

  const frames: Buffer[] = [];
  const { id, publicKey, fingerprint, signer } = f.active;
  const client = createLinuxServiceClient(f.binding, (frame) => {
    frames.push(frame);
    return answer(
      frame,
      frames.length === 1
        ? { publicKey, fingerprint, revision: f.state.revision }
        : signer.signExchange(f.proofs.exchange),
    );
  });
  (await client.open(f.context, id, fingerprint)).signExchange(f.proofs.exchange);
  let live = true;
  const provider: typeof f.provider = {
    ...f.provider,
    authorize: () => live,
    open: async () => ({
      ...signer,
      signExchange(challenge) {
        const proof = signer.signExchange(challenge);
        live = false;
        return proof;
      },
    }),
  };
  const dispatch = createLinuxServiceDispatcher(f.binding, provider, () => true);
  await dispatch(frames[0]!);
  expect(await refused(dispatch(frames[1]!))).toBe(true);
});
