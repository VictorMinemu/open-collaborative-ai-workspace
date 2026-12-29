import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  BoundDeviceTokenClaims,
  DeviceAccessToken,
  DeviceGrantBinding,
  DeviceGrantRecoveryRequest,
  type DeviceSocketChallenge,
} from "@ocw/contracts";
import {
  DeviceClientId,
  DeviceExchangeChallenge,
  DeviceFingerprint,
  DeviceProof,
  DevicePublicKey,
} from "@ocw/protocol";
import { z } from "zod";
import type { SignedDeviceCredential } from "./device-link.js";
import {
  createDeviceSigner,
  type DeviceKeyStore,
  type DeviceSigner,
  openDeviceSigner,
} from "./device-signer.js";
import type { ServiceManagerKind } from "./service/types.js";

const unavailable = "Protected device key unavailable";
function requireKey(condition: unknown): asserts condition {
  if (!condition) throw new Error(unavailable);
}

const Account = {
  manager: z.enum(["systemd-user", "systemd-system", "launchd", "none"]),
  account: z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/)
    .refine((name) => name.toLowerCase() !== "root"),
  uid: z.int().positive(),
};
const Context = z.strictObject({
  ...Account,
  reference: z.uuid(),
  origin: DeviceExchangeChallenge.shape.origin,
  clientId: DeviceClientId,
});
export type ServiceKeyContext = Readonly<z.infer<typeof Context>>;

const Attestation = z.strictObject({
  ...Account,
  kind: z.enum(["systemd-encrypted", "restricted-signer", "restricted-keychain", "account-file"]),
  isolation: z.enum(["restricted-helper", "separate-user", "same-account"]),
  executionUid: z.int().positive().optional(),
});
type Attestation = z.infer<typeof Attestation>;

const Slot = z.strictObject({
  id: z.uuid(),
  fingerprint: DeviceFingerprint,
  generation: DeviceGrantBinding.shape.generation,
});
type Slot = z.infer<typeof Slot>;
const Active = Slot.extend({ recovery: DeviceGrantRecoveryRequest });
const State = z.strictObject({
  context: Context,
  kind: Attestation.shape.kind,
  revision: z.uuid(),
  pending: Slot.extend({ recovery: DeviceGrantRecoveryRequest.optional() }).optional(),
  active: Active.optional(),
  previous: Slot.optional(),
});

export { Context as ServiceKeyContextSchema, State as ServiceKeyStateSchema };
export type ServiceKeyState = z.infer<typeof State>;

type SignerSlots = {
  create(scope: ServiceKeyContext, id: string): Promise<DeviceSigner>;
  open(scope: ServiceKeyContext, id: string, fingerprint: string): Promise<DeviceSigner>;
};

/**
 * Installed by a trusted service supervisor only. Never construct a provider from a file, an
 * environment variable or a caller's assertion. The single exception is ADR-0110's account-file
 * custody (`service/account-file-custody.ts`), registered by the CLI entry only when no qualified
 * supervisor exists. It attests `account-file` / `same-account`, never a protected kind. The protected authority checks its caller and
 * key access on every use. A helper must refuse invocation from a coding process of the same UID.
 * The state and the slots share the provider's protected namespace, including after restart.
 */
export interface ProtectedDeviceProvider extends SignerSlots {
  attest(): Promise<unknown>;
  /** Check the caller, unlocked entry, current key and pending or active slot at signing time.
   * A remote signer must also enforce these checks atomically in its own signing operation. */
  authorize(scope: ServiceKeyContext, id: string, fingerprint: string): boolean;
  read(scope: ServiceKeyContext): Promise<unknown>;
  /** Atomically compare the current revision, persist the new state, and retire only an
   * explicitly superseded, application-owned slot. An ambiguous result is reconciled by read. */
  replace(
    scope: ServiceKeyContext,
    expected: string | null,
    next: ServiceKeyState,
    retireId?: string,
  ): Promise<boolean>;
}

/** For use inside the protected authority. An external signer can implement SignerSlots directly. */
export function protectedSignerSlots(
  slot: (scope: ServiceKeyContext, id: string) => DeviceKeyStore,
): SignerSlots {
  return {
    create: (scope, id) => createDeviceSigner(slot(scope, id), scope),
    open: (scope, id, fingerprint) => openDeviceSigner(slot(scope, id), fingerprint, scope),
  };
}

type Credential = Readonly<
  Pick<ServiceKeyContext, "reference" | "manager" | "account" | "uid"> & Pick<Attestation, "kind">
>;
const issued = new WeakSet<Credential>();
export type ServiceSignerBinding = { credential: Credential; uid: number; account: string };

/** Render only references handed directly to the manager by a qualified provider. */
export function serviceSignerCredential(
  binding: ServiceSignerBinding,
  manager: ServiceManagerKind,
): Credential {
  const { credential, uid, account } = binding;
  requireKey(
    issued.has(credential) &&
      credential.manager === manager &&
      credential.uid === uid &&
      credential.account === account,
  );
  return credential;
}

/** Management uses the same attested non-root account and isolation policy,
 * independently of whether device enrollment has finished. */
export function serviceHostProfile(input: unknown) {
  const profile = Attestation.parse(input);
  qualify(profile);
  return profile;
}

function qualify(profile: Attestation) {
  // ADR-0110: the same account holds the key file. This kind never claims another isolation.
  if (profile.kind === "account-file" || profile.isolation === "same-account") {
    requireKey(
      profile.kind === "account-file" &&
        profile.isolation === "same-account" &&
        profile.executionUid === undefined &&
        profile.manager === "none",
    );
    return;
  }
  if (profile.isolation === "separate-user")
    requireKey(profile.executionUid !== undefined && profile.executionUid !== profile.uid);
  if (profile.manager === "launchd") {
    requireKey(profile.kind === "restricted-keychain" && profile.isolation === "restricted-helper");
    return;
  }
  if (profile.kind === "restricted-signer") requireKey(profile.isolation === "restricted-helper");
  else
    requireKey(
      profile.kind === "systemd-encrypted" &&
        (profile.manager === "systemd-user" || profile.manager === "systemd-system"),
    );
}

function checkRecovery(r: DeviceGrantRecoveryRequest, slot: Slot, scope: ServiceKeyContext) {
  requireKey(
    r.clientId === scope.clientId && r.fingerprint === slot.fingerprint && r.generation === slot.generation,
  );
}
function matches(r: DeviceGrantRecoveryRequest, answer: DeviceGrantBinding) {
  return (
    r.organizationId === answer.organizationId &&
    r.deviceId === answer.deviceId &&
    r.generation === answer.generation &&
    r.approvalId === answer.recoveryId
  );
}

function validate(state: ServiceKeyState, scope: ServiceKeyContext, kind: Attestation["kind"]) {
  const { pending, active, previous, context } = state;
  requireKey(
    state.kind === kind &&
      context.reference === scope.reference &&
      context.uid === scope.uid &&
      context.account === scope.account &&
      context.manager === scope.manager &&
      context.origin === scope.origin &&
      context.clientId === scope.clientId,
  );
  requireKey(active || pending);
  if (active) checkRecovery(active.recovery, active, scope);
  if (previous)
    requireKey(
      active &&
        previous.id !== active.id &&
        previous.generation + 1 === active.generation &&
        previous.fingerprint !== active.fingerprint,
    );
  if (pending) {
    requireKey(
      !previous &&
        pending.generation === (active?.generation ?? 0) + 1 &&
        pending.id !== active?.id &&
        pending.fingerprint !== active?.fingerprint,
    );
    if (pending.recovery) {
      checkRecovery(pending.recovery, pending, scope);
      if (active)
        requireKey(
          pending.recovery.deviceId === active.recovery.deviceId &&
            pending.recovery.organizationId === active.recovery.organizationId &&
            pending.recovery.ownerUserId === active.recovery.ownerUserId,
        );
    }
  }
}

/** Public key and fingerprint must identify the same provider slot after every open. */
function checked(signer: DeviceSigner, expected: string, authorize: () => boolean): DeviceSigner {
  const key = DevicePublicKey.parse(signer.publicKey);
  requireKey(
    signer.fingerprint === expected &&
      createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex") === expected,
  );
  // Previously opened handles must stop working on lock, replacement or retirement. Expose
  // only the signer's public surface even if a native adapter supplies other fields.
  function issue(sign: () => DeviceProof) {
    try {
      requireKey(authorize() === true);
      return DeviceProof.parse(sign());
    } catch {
      throw new Error(unavailable);
    }
  }
  return Object.freeze<DeviceSigner>({
    publicKey: key,
    fingerprint: expected,
    signEnrollment: (...args) => issue(() => signer.signEnrollment(...args)),
    signRecovery: (...args) => issue(() => signer.signRecovery(...args)),
    signExchange: (...args) => issue(() => signer.signExchange(...args)),
    signSocket: (...args) => issue(() => signer.signSocket(...args)),
    signRotation: (...args) => issue(() => signer.signRotation(...args)),
  });
}

/**
 * The public reference locates a protected record, never a bearer. Only the service provider
 * persists the pending, active and superseded generations. Errors never trigger a fallback.
 */
export function serviceDeviceKeys(context: ServiceKeyContext, provider?: ProtectedDeviceProvider) {
  const input = { ...context };
  async function use<T>(
    run: (
      store: ProtectedDeviceProvider,
      scope: ServiceKeyContext,
      state: ServiceKeyState | null,
      kind: Attestation["kind"],
    ) => Promise<T>,
  ): Promise<T> {
    try {
      requireKey(provider && typeof provider.authorize === "function");
      const scope = Object.freeze(Context.parse(input));
      const profile = serviceHostProfile(await provider.attest());
      requireKey(
        profile.account === scope.account && profile.uid === scope.uid && profile.manager === scope.manager,
      );
      const state = State.nullable().parse(await provider.read(scope));
      if (state) validate(state, scope, profile.kind);
      return await run(provider, scope, state, profile.kind);
    } catch {
      // Do not propagate provider errors, parser output or filesystem details.
      throw new Error(unavailable);
    }
  }
  async function commit(
    store: ProtectedDeviceProvider,
    scope: ServiceKeyContext,
    before: ServiceKeyState | null,
    next: Omit<ServiceKeyState, "revision">,
    retireId?: string,
  ) {
    const record = State.parse({ ...next, revision: randomUUID() });
    validate(record, scope, record.kind);
    requireKey(await store.replace(scope, before?.revision ?? null, record, retireId));
  }
  async function reopen(store: ProtectedDeviceProvider, scope: ServiceKeyContext, slot: Slot) {
    const { id, fingerprint } = slot;
    const authorize = () => store.authorize(scope, id, fingerprint) === true;
    const signer = checked(await store.open(scope, id, fingerprint), fingerprint, authorize);
    requireKey(authorize());
    return signer;
  }

  return Object.freeze({
    /** Reuse an existing candidate on retries. Rotation requires an explicit next generation. */
    prepare(generation = 1) {
      return use(async (store, scope, state, kind) => {
        requireKey(!state?.previous && generation === (state?.active?.generation ?? 0) + 1);
        if (state?.pending) return reopen(store, scope, state.pending);
        const id = randomUUID();
        const created = await store.create(scope, id);
        const pending = { id, generation, fingerprint: DeviceFingerprint.parse(created.fingerprint) };
        await commit(store, scope, state, { context: scope, kind, active: state?.active, pending });
        // Confirm that the published record is usable by this service before asking anyone for approval.
        return reopen(store, scope, pending);
      });
    },
    pending() {
      return use(async (store, scope, state) => {
        requireKey(state?.pending);
        return {
          signer: await reopen(store, scope, state.pending),
          generation: state.pending.generation,
          recovery: state.pending.recovery,
        };
      });
    },
    /** Persist the public recovery coordinates before sending the completion proof. */
    remember(input: DeviceGrantRecoveryRequest) {
      return use(async (store, scope, state) => {
        const recovery = DeviceGrantRecoveryRequest.parse(input);
        requireKey(state?.pending);
        const old = state.pending.recovery;
        if (old)
          requireKey(
            old.ownerUserId === recovery.ownerUserId &&
              matches(old, {
                organizationId: recovery.organizationId,
                deviceId: recovery.deviceId,
                generation: recovery.generation,
                recoveryId: recovery.approvalId,
              }),
          );
        await reopen(store, scope, state.pending);
        await commit(store, scope, state, { ...state, pending: { ...state.pending, recovery } });
      });
    },
    /** Release only this expired approval. Retry with the original protected slot. */
    releaseExpired(input: DeviceGrantRecoveryRequest) {
      return use(async (store, scope, state) => {
        const expected = DeviceGrantRecoveryRequest.parse(input);
        const pending = state?.pending;
        requireKey(
          state &&
            pending?.recovery &&
            isDeepStrictEqual(pending.recovery, expected) &&
            state.active?.recovery.approvalId !== expected.approvalId,
        );
        await reopen(store, scope, pending);
        await commit(store, scope, state, { ...state, pending: { ...pending, recovery: undefined } });
      });
    },
    /** Called only after the authenticated activation or recovery reply. An ambiguous
     * successful commit can be acknowledged again without creating another candidate. */
    promote(input: DeviceGrantBinding) {
      return use(async (store, scope, state) => {
        const answer = DeviceGrantBinding.parse(input);
        requireKey(state);
        if (!state.pending) {
          requireKey(state.active && matches(state.active.recovery, answer));
          await reopen(store, scope, state.active);
          return;
        }
        const { pending, active } = state;
        requireKey(pending.recovery && matches(pending.recovery, answer));
        await reopen(store, scope, pending);
        await commit(store, scope, state, {
          ...state,
          active: { ...pending, recovery: pending.recovery },
          pending: undefined,
          previous: active && {
            id: active.id,
            generation: active.generation,
            fingerprint: active.fingerprint,
          },
        });
      });
    },
    active() {
      return use(async (store, scope, state) => {
        requireKey(state?.active);
        return { signer: await reopen(store, scope, state.active), recovery: state.active.recovery };
      });
    },
    /** Call after a signed reconnect has confirmed the new generation. External slots stay external. */
    retire(input: DeviceGrantBinding) {
      return use(async (store, scope, state, kind) => {
        const answer = DeviceGrantBinding.parse(input);
        requireKey(state?.active && matches(state.active.recovery, answer));
        await reopen(store, scope, state.active);
        if (state.previous)
          await commit(
            store,
            scope,
            state,
            { ...state, previous: undefined },
            kind === "restricted-signer" ? undefined : state.previous.id,
          );
      });
    },
    serviceCredential() {
      return use(async (store, scope, state, kind) => {
        requireKey(state?.active);
        await reopen(store, scope, state.active);
        const { reference, account, uid, manager } = scope;
        const credential = Object.freeze({ reference, account, uid, manager, kind });
        issued.add(credential);
        return credential;
      });
    },
  });
}

/** A diagnostic may inspect a protected service identity without preparing, promoting or
 * retiring a key. Reopen after exchange to catch an intervening lock or replacement. */
export async function verifyServiceKey(
  source: {
    context: ServiceKeyContext;
    provider: ProtectedDeviceProvider;
    keyStatus?: () => Promise<"present" | "locked" | "lost">;
  },
  expected: {
    origin: string;
    reference: string;
    deviceId: string;
    organizationId: string;
    account: string;
    uid: number;
    manager?: ServiceManagerKind;
  },
  exchange: (keys: ReturnType<typeof serviceDeviceKeys>) => Promise<void>,
) {
  const { context, provider } = source;
  if (context.origin !== expected.origin) return "wrong_origin" as const;
  // ADR-0110: account-file custody attests no service manager, so the installed unit's manager is not compared.
  const custody = await provider.attest().then(
    (profile) => serviceHostProfile(profile).kind,
    () => null,
  );
  if (
    context.clientId !== "ocw-runtime" ||
    context.reference !== expected.reference ||
    context.account !== expected.account ||
    context.uid !== expected.uid ||
    (expected.manager !== undefined && custody !== "account-file" && context.manager !== expected.manager)
  )
    return "mismatch" as const;
  const keys = serviceDeviceKeys(context, provider);
  async function inspect() {
    const status = await source.keyStatus?.();
    if (status === "lost" || status === "locked") return status;
    requireKey(!source.keyStatus || status === "present");
    const { recovery } = await keys.active();
    if (recovery.deviceId !== expected.deviceId || recovery.organizationId !== expected.organizationId)
      return "mismatch" as const;
    return recovery;
  }
  const before = await inspect();
  if (typeof before === "string") return before;
  await exchange(keys);
  const now = await inspect();
  if (typeof now === "string") return now;
  return now.generation === before.generation &&
    now.fingerprint === before.fingerprint &&
    now.approvalId === before.approvalId
    ? ("valid" as const)
    : ("mismatch" as const);
}

/** Confirm a fresh signed exchange for the exact protected generation. The
 * daemon and both enrollment clients enforce the same challenge and token checks. */
export async function exchangeDeviceKey(
  config: { serverUrl: string; deviceId?: string | undefined },
  keys: Pick<ReturnType<typeof serviceDeviceKeys>, "active">,
  signal: AbortSignal,
  options: {
    fetchFn?: typeof fetch | undefined;
    now?: (() => number) | undefined;
    endpoint?: string;
    timeoutMs?: number;
    refreshMarginMs?: number;
    /** `token` = the signed proof itself was refused, after the same server accepted the challenge request. */
    rejected?: (status: number, step: "challenge" | "token") => Error;
  } = {},
): Promise<SignedDeviceCredential> {
  const clock = options.now ?? Date.now;
  const { signer, recovery } = await keys.active();
  const { deviceId, organizationId, ownerUserId, clientId, generation, fingerprint } = recovery;
  const origin = new URL(config.serverUrl).origin;
  const requireBinding = (c: DeviceExchangeChallenge | DeviceSocketChallenge) => {
    signal.throwIfAborted();
    if (
      c.origin !== origin ||
      c.deviceId !== deviceId ||
      deviceId !== config.deviceId ||
      c.organizationId !== organizationId ||
      c.ownerUserId !== ownerUserId ||
      c.clientId !== clientId ||
      c.generation !== generation ||
      c.fingerprint !== fingerprint ||
      c.expiresAt <= clock()
    )
      throw new Error("Invalid device challenge");
  };
  const target = new URL(config.serverUrl);
  if (
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    !DeviceExchangeChallenge.shape.origin.safeParse(target.origin).success
  )
    throw new Error("Invalid device origin");
  const endpoint = options.endpoint ?? `${target.toString().replace(/\/$/, "")}/api/v1/devices/token`;
  if (new URL(endpoint).origin !== origin) throw new Error("Invalid device origin");
  async function post(url: string, body: unknown, step: "challenge" | "token") {
    signal.throwIfAborted();
    const res = await (options.fetchFn ?? fetch)(url, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 10_000)]),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw options.rejected?.(res.status, step) ?? new Error(unavailable);
    }
    const value: unknown = await res.json();
    signal.throwIfAborted();
    return value;
  }
  const c = DeviceExchangeChallenge.parse(
    await post(
      endpoint.replace(/\/token$/, "/challenge"),
      {
        deviceId,
        organizationId,
        ownerUserId,
        clientId,
        generation,
        fingerprint,
      },
      "challenge",
    ),
  );
  requireBinding(c);
  if (c.expiresAt > clock() + 60_000) throw new Error("Invalid exchange deadline");
  const { token, expiresAt } = DeviceAccessToken.strict().parse(
    await post(
      endpoint,
      {
        challengeId: c.challengeId,
        publicKey: signer.publicKey,
        proof: signer.signExchange(c, clock()),
      },
      "token",
    ),
  );
  // A consistency check on the response from the pinned API. Only the API verifies the JWT signature.
  if (token.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
    throw new Error("Invalid signed exchange");
  const claims = BoundDeviceTokenClaims.parse(
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")),
  );
  const expiresAtMs = Date.parse(expiresAt);
  const refreshAtMs = expiresAtMs - (options.refreshMarginMs ?? 60_000);
  if (
    claims.sub !== deviceId ||
    claims.org !== organizationId ||
    claims.keyId !== fingerprint ||
    claims.generation !== generation ||
    new URL(claims.iss).origin !== origin ||
    claims.exp * 1000 !== expiresAtMs ||
    claims.exp - claims.iat !== 600 ||
    claims.iat * 1000 > clock() ||
    refreshAtMs <= clock()
  )
    throw new Error("Invalid signed exchange");
  return {
    token,
    expiresAtMs,
    refreshAtMs,
    deviceId,
    organizationId,
    sign(challenge) {
      requireBinding(challenge);
      return signer.signSocket(challenge, token, clock());
    },
  };
}
