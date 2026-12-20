// ADR-0100. Payloads for the supervisor's private, authenticated inherited channel.
// The transport owns framing, peer isolation, I/O deadlines and descriptor closure.
import { createHash, createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DeviceEnrollmentChallenge,
  DeviceExchangeChallenge,
  DeviceFingerprint,
  DeviceProof,
  DevicePublicKey,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceSocketChallenge,
  deviceProofBytes,
} from "@ocw/protocol";
import { z } from "zod";
import { ServiceControlRecordSchema } from "../control-secret.js";
import {
  type ServiceKeyContext,
  ServiceKeyContextSchema,
  ServiceKeyStateSchema,
  serviceHostProfile,
} from "../device-key-store.js";
import type { DeviceSigner } from "../device-signer.js";
import type { createLinuxDeviceProvider, LinuxDeviceOperation } from "./linux-device-provider.js";

type Provider = ReturnType<typeof createLinuxDeviceProvider>;
export const LINUX_FRAME_LIMIT = 32 * 1024;
const windowMs = 2_000;
const now = () => Number(process.hrtime.bigint() / 1_000_000n);
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const denied = () => new Error("Protected service channel unavailable");
function check(condition: unknown): asserts condition {
  if (!condition) throw denied();
}

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Binding = z.strictObject({
  context: ServiceKeyContextSchema,
  installationId: z.uuid(),
  generation: z.int().positive(),
  closureSha256: sha256,
  channelId: z.uuid(),
});
export type LinuxServiceBinding = Readonly<z.infer<typeof Binding>>;

function pin(input: LinuxServiceBinding) {
  try {
    const binding = Binding.parse(input);
    const { context, channelId } = binding;
    check(context.manager === "systemd-system" && context.clientId === "ocw-runtime");
    return {
      context: Object.freeze(context),
      channelId,
      bindingSha256: hash(JSON.stringify(binding)),
      current: () => isDeepStrictEqual(input, binding),
    };
  } catch {
    throw denied();
  }
}

const slot = { id: z.uuid(), fingerprint: DeviceFingerprint };
const opened = { ...slot, revision: z.uuid() };
const scope = ServiceControlRecordSchema.shape.scope;
const expected = z.uuid().nullable();
const Call = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("attest") }),
  z.strictObject({ op: z.literal("keyStatus") }),
  z.strictObject({ op: z.literal("read") }),
  z.strictObject({ op: z.literal("create"), id: z.uuid() }),
  z.strictObject({ op: z.literal("open"), ...slot }),
  z.strictObject({ op: z.literal("authorize"), ...slot }),
  z.strictObject({
    op: z.literal("replace"),
    expected,
    next: ServiceKeyStateSchema,
    retireId: z.uuid().optional(),
  }),
  z.strictObject({ op: z.literal("readControl"), scope }),
  z.strictObject({ op: z.literal("authorizeControl"), scope, revision: z.uuid() }),
  z.strictObject({ op: z.literal("replaceControl"), scope, expected, next: ServiceControlRecordSchema }),
  z.strictObject({ op: z.literal("signEnrollment"), ...opened, challenge: DeviceEnrollmentChallenge }),
  z.strictObject({ op: z.literal("signRecovery"), ...opened, challenge: DeviceRecoveryChallenge }),
  z.strictObject({ op: z.literal("signExchange"), ...opened, challenge: DeviceExchangeChallenge }),
  z.strictObject({
    op: z.literal("signSocket"),
    ...opened,
    challenge: DeviceSocketChallenge,
    jwt: z
      .string()
      .max(8192)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  }),
  z.strictObject({
    op: z.literal("signRotation"),
    ...opened,
    challenge: DeviceRotationChallenge,
    role: z.enum(["current", "candidate"]),
  }),
]);
type Call = z.infer<typeof Call>;

const publicKey = z.strictObject({ publicKey: DevicePublicKey, fingerprint: DeviceFingerprint });
const replies = {
  attest: z.unknown().transform(serviceHostProfile),
  keyStatus: z.enum(["present", "lost"]),
  read: ServiceKeyStateSchema.nullable(),
  create: publicKey,
  open: publicKey.extend({ revision: z.uuid() }),
  authorize: z.literal(true),
  replace: z.boolean(),
  readControl: ServiceControlRecordSchema.nullable(),
  authorizeControl: z.literal(true),
  replaceControl: z.boolean(),
  signEnrollment: DeviceProof,
  signRecovery: DeviceProof,
  signExchange: DeviceProof,
  signSocket: DeviceProof,
  signRotation: DeviceProof,
} satisfies Record<Call["op"], z.ZodType>;

const header = {
  version: z.literal(1),
  channelId: z.uuid(),
  bindingSha256: sha256,
  seq: z.int().positive(),
  deadline: z.int().positive(),
};
const Request = z.strictObject({ ...header, call: Call });
function response(call: Call) {
  return z.strictObject({
    ...header,
    requestSha256: sha256,
    op: z.literal(call.op),
    result: replies[call.op],
  });
}

function encode(value: unknown) {
  const frame = Buffer.from(JSON.stringify(value));
  check(frame.length <= LINUX_FRAME_LIMIT);
  return frame;
}

function decode<T>(data: Buffer, schema: z.ZodType<T>) {
  check(Buffer.isBuffer(data) && data.length > 0 && data.length <= LINUX_FRAME_LIMIT);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  const value = schema.parse(JSON.parse(text));
  check(JSON.stringify(value) === text);
  return value;
}

function validateCall(call: Call, context: ServiceKeyContext) {
  if (call.op === "replace")
    check(call.next.kind === "systemd-encrypted" && isDeepStrictEqual(context, call.next.context));
  if (call.op === "replaceControl") check(call.scope === call.next.scope);
  if ("challenge" in call) {
    const challenge = call.challenge;
    const expected =
      call.op === "signRotation" && call.role === "current"
        ? call.challenge.oldFingerprint
        : challenge.fingerprint;
    check(
      challenge.origin === context.origin &&
        challenge.clientId === context.clientId &&
        expected === call.fingerprint &&
        challenge.expiresAt > Date.now(),
    );
    if (call.op === "signSocket") check(hash(call.jwt) === call.challenge.jwtDigest);
  }
}

function validateResult(call: Call, context: ServiceKeyContext, value: unknown) {
  if (call.op === "attest") {
    const { account, uid, manager } = context;
    check(
      isDeepStrictEqual(value, {
        account,
        uid,
        manager,
        kind: "systemd-encrypted",
        isolation: "restricted-helper",
      }),
    );
  }
  if (call.op === "open" || call.op === "create") {
    const result = replies[call.op].parse(value);
    check(hash(Buffer.from(result.publicKey, "base64url")) === result.fingerprint);
    if (call.op === "open") check(result.fingerprint === call.fingerprint);
  }
  if (call.op === "read" && value !== null) {
    const record = ServiceKeyStateSchema.parse(value);
    check(record.kind === "systemd-encrypted" && isDeepStrictEqual(context, record.context));
  }
  if (call.op === "readControl" && value !== null)
    check(ServiceControlRecordSchema.parse(value).scope === call.scope);
}

async function invoke(call: Call, context: ServiceKeyContext, provider: Provider, live: () => void) {
  switch (call.op) {
    case "attest":
      return provider.attest();
    case "keyStatus":
      return provider.keyStatus();
    case "read":
      return provider.read(context);
    case "create": {
      const { publicKey, fingerprint } = await provider.create(context, call.id);
      return { publicKey, fingerprint };
    }
    case "authorize":
      return provider.authorize(context, call.id, call.fingerprint);
    case "replace":
      return provider.replace(context, call.expected, call.next, call.retireId);
    case "readControl":
      return provider.readControl(call.scope);
    case "authorizeControl":
      return provider.authorizeControl(call.scope, call.revision);
    case "replaceControl":
      return provider.replaceControl(call.scope, call.expected, call.next);
  }

  // Reopen for this purpose only. A previous client handle cannot silently
  // switch to a newer revision, even when the key's fingerprint is unchanged.
  const { id, fingerprint } = call;
  const signer = await provider.open(context, id, fingerprint);
  live();
  const state = ServiceKeyStateSchema.parse(await provider.read(context));
  live();
  check(
    state.kind === "systemd-encrypted" &&
      isDeepStrictEqual(state.context, context) &&
      [state.active, state.pending].some((slot) => slot?.id === id && slot.fingerprint === fingerprint) &&
      signer.fingerprint === fingerprint &&
      provider.authorize(context, id, fingerprint) === true,
  );
  if (call.op === "open") return { publicKey: signer.publicKey, fingerprint, revision: state.revision };
  check(call.revision === state.revision);
  live();
  switch (call.op) {
    case "signEnrollment":
      return signer.signEnrollment(call.challenge);
    case "signRecovery":
      return signer.signRecovery(call.challenge);
    case "signExchange":
      return signer.signExchange(call.challenge);
    case "signSocket":
      return signer.signSocket(call.challenge, call.jwt);
    case "signRotation":
      return signer.signRotation(call.challenge, call.role);
  }
}

export function createLinuxServiceDispatcher(
  binding: LinuxServiceBinding,
  provider: Provider,
  allowed: (op: LinuxDeviceOperation) => boolean,
): (request: Buffer) => Promise<Buffer> {
  const pinned = pin(binding);
  let next = 1,
    closed = false,
    busy = false;
  return async (frame) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      check(!closed && !busy);
      busy = true;
      const { call, ...meta } = decode(frame, Request);
      check(
        meta.bindingSha256 === pinned.bindingSha256 &&
          meta.channelId === pinned.channelId &&
          meta.seq === next++,
      );
      const requestSha256 = hash(frame);
      const live = () => {
        const budget = meta.deadline - now();
        check(!closed && budget > 0 && budget <= windowMs && pinned.current() && allowed(call.op) === true);
        // Verifying the caller and release can itself exhaust the budget.
        check(!closed && pinned.current());
        if ("challenge" in call) check(call.challenge.expiresAt > Date.now());
        const remaining = meta.deadline - now();
        check(remaining > 0 && remaining <= budget);
        return remaining;
      };
      validateCall(call, pinned.context);
      const remaining = live();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(denied()), remaining);
      });
      const result = await Promise.race([invoke(call, pinned.context, provider, live), timeout]);
      const reply = response(call).parse({ ...meta, requestSha256, op: call.op, result });
      validateResult(call, pinned.context, reply.result);
      // A rotation or revocation can finish while an async operation resolves.
      if (call.op === "readControl" && reply.result !== null) {
        live();
        const { revision } = ServiceControlRecordSchema.parse(reply.result);
        check(provider.authorizeControl(call.scope, revision) === true);
      }
      if ("challenge" in call || call.op === "open") {
        live();
        check(provider.authorize(pinned.context, call.id, call.fingerprint) === true);
      }
      const bytes = encode(reply);
      live();
      return bytes;
    } catch {
      closed = true;
      throw denied();
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  };
}

export function createLinuxServiceClient(
  binding: LinuxServiceBinding,
  exchange: (request: Buffer) => Buffer,
): Provider {
  const pinned = pin(binding);
  let seq = 0,
    closed = false,
    busy = false;
  function send<C extends Call>(
    input: C,
    context?: ServiceKeyContext,
    key?: string,
  ): z.infer<(typeof replies)[C["op"]]>;
  function send(input: Call, context?: ServiceKeyContext, key?: string): unknown {
    try {
      check(!closed && !busy && pinned.current());
      busy = true;
      const call = Call.parse(input);
      if ("id" in call || call.op === "read" || call.op === "replace")
        check(isDeepStrictEqual(context, pinned.context));
      validateCall(call, pinned.context);
      const request = Request.parse({
        version: 1,
        channelId: pinned.channelId,
        bindingSha256: pinned.bindingSha256,
        seq: ++seq,
        deadline: now() + windowMs,
        call,
      });
      const frame = encode(request);
      const requestSha256 = hash(frame);
      const answer = decode(exchange(frame), response(call));
      check(
        answer.channelId === request.channelId &&
          answer.bindingSha256 === request.bindingSha256 &&
          answer.seq === request.seq &&
          answer.deadline === request.deadline &&
          answer.requestSha256 === requestSha256,
      );
      validateResult(call, pinned.context, answer.result);
      if ("challenge" in call) {
        check(key && call.challenge.expiresAt > Date.now());
        const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key } });
        check(
          verify(
            null,
            deviceProofBytes(call.challenge),
            publicKey,
            Buffer.from(DeviceProof.parse(answer.result).signature, "base64url"),
          ),
        );
      }
      check(!closed && pinned.current() && now() < request.deadline);
      return answer.result;
    } catch {
      closed = true;
      throw denied();
    } finally {
      busy = false;
    }
  }

  function handle(
    context: ServiceKeyContext,
    id: string,
    identity: z.infer<typeof publicKey> & { revision?: string },
  ) {
    const { publicKey, fingerprint } = identity;
    // A staged slot returns public identity only. Proof requires an explicit open after commit.
    function slot() {
      if (!identity.revision) {
        closed = true;
        throw denied();
      }
      return { id, fingerprint, revision: identity.revision };
    }
    return Object.freeze<DeviceSigner>({
      publicKey,
      fingerprint,
      signEnrollment: (challenge) => send({ op: "signEnrollment", ...slot(), challenge }, context, publicKey),
      signRecovery: (challenge) => send({ op: "signRecovery", ...slot(), challenge }, context, publicKey),
      signExchange: (challenge) => send({ op: "signExchange", ...slot(), challenge }, context, publicKey),
      signSocket: (challenge, jwt) =>
        send({ op: "signSocket", ...slot(), challenge, jwt }, context, publicKey),
      signRotation: (challenge, role) =>
        send({ op: "signRotation", ...slot(), challenge, role }, context, publicKey),
    });
  }
  return Object.freeze<Provider>({
    attest: async () => send({ op: "attest" }),
    keyStatus: async () => send({ op: "keyStatus" }),
    read: async (context) => send({ op: "read" }, context),
    create: async (context, id) => handle(context, id, send({ op: "create", id }, context)),
    open: async (context, id, fingerprint) =>
      handle(context, id, send({ op: "open", id, fingerprint }, context)),
    authorize: (context, id, fingerprint) => send({ op: "authorize", id, fingerprint }, context),
    replace: async (context, expected, next, retireId) =>
      send({ op: "replace", expected, next, retireId }, context),
    readControl: async (scope) => send({ op: "readControl", scope }),
    authorizeControl: (scope, revision) => send({ op: "authorizeControl", scope, revision }),
    replaceControl: async (scope, expected, next) => send({ op: "replaceControl", scope, expected, next }),
  });
}
