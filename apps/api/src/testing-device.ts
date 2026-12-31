import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  type ConnectorBridgeCapability,
  DeviceAccessToken,
  DeviceExchangeChallenge,
  DeviceGrantBinding,
  DeviceRotationChallenge,
  type DeviceTerminalReport,
  deviceProofBytes,
  type FolderCapabilities,
  RUNTIME_FILE_ROUTE,
  RuntimeFilePutAnswer,
  type RuntimeId,
  type RuntimeSelfStatus,
  SessionArtifactCommandFrame,
  SessionFileReadPayload,
  SessionFileWritePayload,
  SocketChallengeFrame,
  SocketProofFrame,
  sessionFileAckError,
  type WorkspaceMcpCapability,
} from "@ocw/contracts";
import WebSocket from "ws";
import type { TestClient, TestStack } from "./testing";
import { pairSignedDevice, type SignedTestDevice, testDeviceIngress } from "./testing-device-grant";

/** Explicit evidence for recovery tests. The default peer remains a legacy host. */
export const resumeCapabilities = {
  supportsImages: false,
  supportsSteer: false,
  supportsResume: true,
  supportsPermissionModes: ["default"],
};

type TestSigner = Omit<SignedTestDevice, "bootstrap">;
interface Pairing {
  signer: TestSigner;
  ingress?: ReturnType<typeof testDeviceIngress>;
  listeners: Set<string>;
  origin: string;
}

// Test callers hold an opaque reference. Only the approved fixture can sign,
// and only on the listener(s) belonging to its disposable test stack.
const prefix = "test-device:";
const handles = new Map<string, Pairing>();
const byServer = new WeakMap<object, Set<string>>();

export async function pairTestDevice(
  stack: TestStack & { peer?: { baseUrl: string } },
  owner: TestClient,
  name: string,
  platform: "darwin" | "linux" | "win32" = "darwin",
  upgrade?: string,
) {
  const { claims, ownerUserId, clientId, publicKey, prove } = await pairSignedDevice(
    stack,
    owner,
    upgrade ? { intent: "upgrade", deviceId: upgrade } : undefined,
    { name, platform },
  );
  return registerTestDevice(stack, { claims, ownerUserId, clientId, publicKey, prove });
}

/** @internal Register a synthetic signed identity only for the disposable test listeners. */
export function registerTestDevice(stack: TestStack & { peer?: { baseUrl: string } }, signer: TestSigner) {
  const server = stack.built.app.server;
  if (!server.listening) throw new Error("Test device is unavailable");
  let keys = byServer.get(server);
  if (!keys) {
    const current = new Set<string>();
    keys = current;
    byServer.set(server, current);
    server.once("close", () => {
      for (const key of current) handles.delete(key);
      byServer.delete(server);
    });
  }
  const token = prefix + randomUUID();
  const listeners = new Set([stack.baseUrl]);
  if (stack.peer) listeners.add(stack.peer.baseUrl);
  keys.add(token);
  handles.set(token, {
    signer,
    listeners,
    ingress: testDeviceIngress(stack),
    origin: new URL(stack.env.OCW_PUBLIC_API_URL).origin,
  });
  return { deviceId: signer.claims.deviceId, token };
}

/** Use both synthetic signers and the real challenge and completion endpoints.
 * Preserve the old handle so in-flight callers retain only the old authority. */
export async function rotateTestDevice(
  stack: TestStack & { peer?: { baseUrl: string } },
  device: string | SignedTestDevice,
) {
  const { baseUrl } = stack;
  const origin = new URL(stack.env.OCW_PUBLIC_API_URL).origin;
  const previous = typeof device === "string" ? pairing(baseUrl, device) : undefined;
  const signer = typeof device === "string" ? previous?.signer : device;
  if (!signer || (previous && previous.origin !== origin)) throw new Error("Test device unavailable");
  const { token } = await signedAccess(baseUrl, { origin, signer });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x;
  if (!key) throw new Error("Missing test public key");
  const keyId = createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex");
  const current = signer.claims;
  const signed: SignedTestDevice = {
    ...signer,
    bootstrap: "",
    publicKey: key,
    claims: { ...current, generation: current.generation + 1, keyId },
    prove: (c) => ({
      version: 1,
      algorithm: "Ed25519",
      signature: sign(null, deviceProofBytes(c), privateKey).toString("base64url"),
    }),
  };
  async function post(suffix: string, data: unknown) {
    const response = await fetch(`${baseUrl}/api/v1/devices/rotate${suffix}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(data),
      redirect: "error",
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Test key change HTTP ${response.status}`);
    }
    return response.json();
  }
  const challenge = DeviceRotationChallenge.safeParse(await post("/challenge", { publicKey: key }));
  if (!challenge.success) throw new Error("Test rotation unavailable");
  const c = challenge.data;
  if (
    c.origin !== origin ||
    c.deviceId !== current.deviceId ||
    c.organizationId !== current.organizationId ||
    c.clientId !== signer.clientId ||
    c.ownerUserId !== signer.ownerUserId ||
    c.expiresAt <= Date.now() ||
    c.generation !== current.generation ||
    c.nextGeneration !== signed.claims.generation ||
    c.oldFingerprint !== current.keyId ||
    c.fingerprint !== keyId
  )
    throw new Error("Unexpected test rotation");
  const reply = DeviceGrantBinding.safeParse(
    await post("", {
      challengeId: c.challengeId,
      proof: { current: signer.prove(c), candidate: signed.prove(c) },
    }),
  );
  if (
    !reply.success ||
    reply.data.deviceId !== current.deviceId ||
    reply.data.organizationId !== current.organizationId ||
    reply.data.generation !== signed.claims.generation
  )
    throw new Error("Test key not confirmed");
  const paired = registerTestDevice(stack, signed);
  const next = pairing(baseUrl, paired.token);
  if (previous && next) for (const listener of previous.listeners) next.listeners.add(listener);
  return { ...paired, signed };
}

function pairing(baseUrl: string, handle: string) {
  if (!handle.startsWith(prefix)) return undefined;
  const entry = handles.get(handle);
  if (!entry?.listeners.has(baseUrl)) throw new Error("Test device is unavailable");
  return entry;
}

async function signedAccess(
  baseUrl: string,
  { signer, origin, ingress }: Pick<Pairing, "signer" | "origin" | "ingress">,
) {
  const { claims, ownerUserId, clientId, publicKey, prove } = signer;
  const { deviceId, organizationId, keyId: fingerprint, generation } = claims;
  async function post(action: "challenge" | "token", body: unknown) {
    const res = await fetch(`${baseUrl}/api/v1/devices/${action}`, {
      method: "POST",
      headers: { ...ingress, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`device token exchange: HTTP ${res.status}`);
    }
    if (res.headers.get("cache-control") !== "no-store") throw new Error("Invalid test device cache policy");
    return res.json();
  }
  const parsed = DeviceExchangeChallenge.safeParse(
    await post("challenge", { deviceId, organizationId, fingerprint, generation, ownerUserId, clientId }),
  );
  if (!parsed.success) throw new Error("Invalid test challenge");
  const c = parsed.data;
  if (
    c.deviceId !== deviceId ||
    c.organizationId !== organizationId ||
    c.fingerprint !== fingerprint ||
    c.generation !== generation ||
    c.ownerUserId !== ownerUserId ||
    c.clientId !== clientId ||
    c.origin !== origin ||
    c.expiresAt <= Date.now()
  )
    throw new Error("Unexpected test challenge");
  const result = DeviceAccessToken.safeParse(
    await post("token", { challengeId: c.challengeId, publicKey, proof: prove(c) }),
  );
  if (!result.success) throw new Error("Invalid test access response");
  return result.data;
}

/**
 * Contracts-level fake daemon for API integration tests: speaks raw Device Link frames (hello, ack, events,
 * capabilities) over a real WebSocket to the API under test. Shared by `workzone.int.test.ts` and the Work Zone
 * controls suites (Phase 03.2).
 */

export type Frame = Record<string, unknown> & { type: string };

export class FakeDevice {
  readonly frames: Frame[] = [];
  /** 07.13 (PD-12): binary frames from the API, kept as they came (never parsed as JSON). */
  readonly binaries: Buffer[] = [];
  private readonly delivered = new Map<string, string>();
  private cursor = 0;
  closed = false;
  /** The API this link was opened against and the device JWT it used (null for a raw device token). */
  baseUrl: string | null = null;
  jwt: string | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (d, isBinary) => {
      if (isBinary) this.binaries.push(asBuffer(d));
      else {
        const frame = JSON.parse(d.toString()) as Frame;
        const { promptId } = (frame.payload ?? {}) as { promptId?: unknown };
        if (frame.type === "command" && frame.kind === "prompt" && typeof promptId === "string")
          this.delivered.set(promptId.toLowerCase(), promptId);
        this.frames.push(frame);
      }
    });
    ws.on("close", () => {
      this.closed = true;
    });
  }

  static open(baseUrl: string, token: string, ingress?: Pairing["ingress"]): Promise<FakeDevice> {
    if (token.startsWith(prefix)) return Promise.reject(new Error("Use the paired test device"));
    const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/runtime/ws`, {
      headers: { ...ingress, authorization: `Bearer ${token}` },
    });
    return new Promise((resolve, reject) => {
      ws.once("open", () => {
        const d = new FakeDevice(ws);
        d.baseUrl = baseUrl;
        d.jwt = token.includes(".") ? token : null;
        resolve(d);
      });
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once("error", reject);
    });
  }

  /** Consume the actual server challenge once. open() remains available to unproven negative clients. */
  static async openSigned(
    baseUrl: string,
    token: string,
    who: TestSigner,
    ingress?: Pairing["ingress"],
  ): Promise<FakeDevice> {
    const client = await FakeDevice.open(baseUrl, token, ingress);
    try {
      const frame = SocketChallengeFrame.safeParse(await client.next(() => true));
      if (!frame.success) throw new Error();
      const c = frame.data.challenge;
      const { deviceId, organizationId, keyId, generation } = who.claims;
      if (
        c.deviceId !== deviceId ||
        c.organizationId !== organizationId ||
        c.fingerprint !== keyId ||
        c.generation !== generation ||
        c.clientId !== who.clientId ||
        c.ownerUserId !== who.ownerUserId ||
        c.jwtDigest !== createHash("sha256").update(token).digest("hex") ||
        Date.now() >= c.expiresAt
      )
        throw new Error();
      client.send(
        SocketProofFrame.parse({ type: "socket.proof", challengeId: c.challengeId, proof: who.prove(c) }),
      );
      return client;
    } catch {
      await client.close();
      throw new Error("Test socket proof failed");
    }
  }

  /** Expose the validated expiry only to signed fixture checks. */
  static async signedGrant(baseUrl: string, handle: string) {
    const entry = pairing(baseUrl, handle);
    if (!entry) throw new Error("Test device is unavailable");
    return signedAccess(baseUrl, entry);
  }

  /** Signed by default. Legacy fixtures supply their own old-wire credential explicitly. */
  static async exchange(baseUrl: string, deviceToken: string): Promise<string> {
    const entry = pairing(baseUrl, deviceToken);
    if (entry) return (await signedAccess(baseUrl, entry)).token;
    const res = await fetch(`${baseUrl}/api/v1/devices/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    if (res.status !== 200) throw new Error(`device token exchange: HTTP ${res.status}`);
    return ((await res.json()) as { token: string }).token;
  }

  /** Authenticate the transport but leave the choice of hello to the caller. */
  static async openPaired(baseUrl: string, handle: string) {
    const entry = pairing(baseUrl, handle);
    const token = await FakeDevice.exchange(baseUrl, handle);
    return entry
      ? FakeDevice.openSigned(baseUrl, token, entry.signer, entry.ingress)
      : FakeDevice.open(baseUrl, token);
  }

  /** Connect like the daemon and send its hello. */
  static async connect(
    baseUrl: string,
    deviceToken: string,
    sessions?: string[],
    opts: {
      workspaceMcp?: WorkspaceMcpCapability;
      /** 07.42 (ADR-0117): the daemon runs the connector bridge (`hello.connectorBridge`); sent only when given. */
      connectorBridge?: ConnectorBridgeCapability;
      codexLoggedIn?: boolean;
      /** The reported Claude Code version (default 2.1.287; null = installed, version unknown). */
      claudeVersion?: string | null;
      /** The reported Codex version (default 0.160.0). */
      codexVersion?: string | null;
      /** Report Codex as not installed (07.11: a runtime that is not installed has no compatibility). */
      codexInstalled?: boolean;
      /** 07.16 (PD-18): how the daemon says it runs (`device.host`); sent only when given. */
      host?: "desktop" | "service";
      folders?: FolderCapabilities;
      /** 07.16 (D-19): the owner's local isolated-server mark (`isolatedServer`); sent only when given. */
      isolatedServer?: boolean;
      /** 07.18 (PD-04): the daemon runs sessions on pool accounts (`hello.accountPool`); sent only when given. */
      accountPool?: 1;
      /** 07.18 (PD-17): whether Claude Code reports a login of its own (default true). */
      claudeLoggedIn?: boolean;
      /** 07.18.1 (D-02): the daemon runs CLIs through the API model proxy (`hello.modelProxy`); sent only when given. */
      modelProxy?: 1;
      usageReceipts?: import("@ocw/contracts").RuntimeUsageCapability;
      /** 07.13 (D-19, PD-20): the Work Zone browser report (`hello.browser`); sent only when given. */
      browser?: { version: 1; optIn: boolean };
      /** ADR-0203: the daemon can hold its owner's terminals (`hello.terminals`); sent only when given. */
      terminals?: DeviceTerminalReport;
      /** 07.13 review MD-01: the pages open on the device as it says hello (`hello.browserPages`); sent only when given. */
      browserPages?: Array<{ sessionId: string; signedIn: boolean }>;
      /** ADR-0045: the daemon copies prompt files into the tree (`hello.promptFiles`); sent only when given. */
      promptFiles?: 1;
      /** ADR-0135: the daemon loads its owner's own agent setup (`hello.personalSetup`); sent only when given. */
      personalSetup?: 1;
      /** ADR-0186: the daemon runs read-only sessions (`hello.readOnly`); sent only when given. */
      readOnly?: 1;
      /** 07.22 (R1): the daemon creates project folders (`hello.projectCreate`); sent only when given. */
      scratch?: boolean;
      projectCreate?: { version: 1; root: boolean; clone: boolean };
      /** ADR-0128: the daemon offers its owner's folders (`hello.projectFolders`); sent only when given. */
      projectFolders?: number;
      /**
       * 07.13.1.1.4 (D-02): the daemon steers a running turn (`steer: 1` on a hello runtime entry); sent only when given.
       * `1` announces it for both runtimes, `{ runtimes }` for the listed ones only.
       */
      steer?: 1 | { runtimes: RuntimeId[] };
      /** A signed current test peer can match a turn. Use false for a legacy peer. */
      controlTargets?: 1 | false;
      /** Offers a bound checkout observation and native thread resume, only on request. */
      recovery?: boolean;
      /** The modes a `recovery` peer says its runtimes run (default: `default` only). */
      permissionModes?: string[];
      /** ADR-0012: the owner's local Full access opt-in (`hello.fullAccessOptIn`); sent only when given. */
      fullAccessOptIn?: boolean;
    } = {},
  ): Promise<FakeDevice> {
    const d = await FakeDevice.openPaired(baseUrl, deviceToken);
    const runtimeFeatures = (id: RuntimeId) => {
      const supportsSteer = opts.steer === 1 || opts.steer?.runtimes.includes(id) === true;
      return {
        ...(supportsSteer ? { steer: 1 } : {}),
        ...(opts.recovery
          ? {
              capabilities: {
                ...resumeCapabilities,
                supportsSteer,
                ...(opts.permissionModes ? { supportsPermissionModes: opts.permissionModes } : {}),
              },
            }
          : {}),
      };
    };
    d.send({
      type: "hello",
      protocolVersion: 1,
      device: {
        name: "Test Mac",
        platform: "darwin",
        daemonVersion: "0.0.0-test",
        ...(opts.host ? { host: opts.host } : {}),
      },
      runtimes: [
        {
          id: "claude-code",
          installed: true,
          version: opts.claudeVersion === undefined ? "2.1.287" : opts.claudeVersion,
          loggedIn: opts.claudeLoggedIn ?? true,
          ...runtimeFeatures("claude-code"),
        },
        opts.codexInstalled === false
          ? { id: "codex", installed: false, version: null, loggedIn: false }
          : {
              id: "codex",
              installed: true,
              version: opts.codexVersion === undefined ? "0.160.0" : opts.codexVersion,
              loggedIn: opts.codexLoggedIn ?? false,
              ...runtimeFeatures("codex"),
            },
      ],
      ...(sessions ? { sessions } : {}),
      ...(opts.recovery ? { checkout: 1 } : {}),
      ...(opts.folders ? { folders: opts.folders } : {}),
      ...(opts.fullAccessOptIn !== undefined ? { fullAccessOptIn: opts.fullAccessOptIn } : {}),
      ...(opts.isolatedServer !== undefined ? { isolatedServer: opts.isolatedServer } : {}),
      ...(opts.accountPool !== undefined ? { accountPool: opts.accountPool } : {}),
      ...(opts.workspaceMcp ? { workspaceMcp: opts.workspaceMcp } : {}),
      ...(opts.connectorBridge ? { connectorBridge: opts.connectorBridge } : {}),
      ...(opts.usageReceipts ? { usageReceipts: opts.usageReceipts } : {}),
      ...(opts.controlTargets !== false ? { controlTargets: 1 } : {}),
      ...(opts.modelProxy !== undefined ? { modelProxy: opts.modelProxy } : {}),
      ...(opts.browser ? { browser: opts.browser } : {}),
      ...(opts.terminals ? { terminals: opts.terminals } : {}),
      ...(opts.browserPages ? { browserPages: opts.browserPages } : {}),
      ...(opts.promptFiles !== undefined ? { promptFiles: opts.promptFiles } : {}),
      ...(opts.personalSetup !== undefined ? { personalSetup: opts.personalSetup } : {}),
      ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
      ...(opts.scratch ? { scratch: true } : {}),
      ...(opts.projectCreate ? { projectCreate: opts.projectCreate } : {}),
      ...(opts.projectFolders ? { projectFolders: opts.projectFolders } : {}),
    });
    await d.next((f) => f.type === "welcome");
    return d;
  }

  send(frame: Record<string, unknown>) {
    this.ws.send(JSON.stringify(frame));
  }

  /** 07.13 (PD-12): one binary Device Link frame (a live JPEG frame on a real daemon). */
  sendBinary(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) =>
      this.ws.send(bytes, { binary: true }, (err) => (err ? reject(err) : resolve())),
    );
  }

  /** 07.13 (D-14, PD-25): a `browser.event` frame (`promptId` and `origin` null unless given). */
  browserEvent(sessionId: string, event: Record<string, unknown> & { kind: string }) {
    this.send({ type: "browser.event", sessionId, promptId: null, origin: null, ...event });
  }

  /** Wait for (and consume) the next frame matching `pred` after the cursor. */
  async next(pred: (f: Frame) => boolean, timeoutMs = 8000): Promise<Frame> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      for (let i = this.cursor; i < this.frames.length; i++) {
        const f = this.frames[i]!;
        if (pred(f)) {
          this.frames.splice(i, 1);
          return f;
        }
      }
      await sleep(20);
    }
    throw new Error(`timed out waiting for frame; got ${this.frames.length} frames`);
  }

  command(kind: string, sessionId?: string, timeoutMs?: number) {
    return this.next(
      (f) => f.type === "command" && f.kind === kind && (!sessionId || f.sessionId === sessionId),
      timeoutMs,
    ) as Promise<Frame & { id: string; kind: string; payload: Record<string, unknown>; sessionId: string }>;
  }

  async offerArtifactSession(supported: boolean) {
    this.send({
      type: "hello",
      protocolVersion: 1,
      checkout: 1,
      resume: 1,
      eventReceipts: 1,
      sessionFiles: 1,
      ...(supported ? { sessionArtifacts: 1 } : {}),
      device: { name: "File host", platform: "linux" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    return this.next((frame) => frame.type === "welcome");
  }

  async artifactCommand(sessionId: string) {
    return SessionArtifactCommandFrame.parse(await this.command("session.artifact.publish", sessionId));
  }

  pending(kind: string) {
    return this.frames.filter((f) => f.type === "command" && f.kind === kind);
  }

  ack(id: string, ok = true, error?: string) {
    this.send({ type: "ack", commandId: id, ...(ok ? { ok: true } : { ok: false, error }) });
  }

  /**
   * 07.17.1.1 (D-08, PD-05): do what the daemon does with a `session.file.write`: GET the bytes from
   * `RUNTIME_FILE_ROUTE/<command id>` under the device JWT, check their size and sha256 against the payload, and ack on
   * the link (`expired` for a 410, `transfer_failed: HTTP <status>` for another refusal, `mismatch` when the bytes
   * differ). With `ackAs` it acks that error without any request (e.g. an old daemon's `invalid command frame`).
   * `baseUrl` and `jwt` default to the link's own. Returns the ack it sent.
   *
   * 07.17.1.1-08: a `session.file.read` PUTs `opts.body` (the session file's bytes; `too_large: <n>` without a request
   * when they exceed the payload's `maxBytes`, as the daemon does) with its `content-length`, and acks ok only when the
   * API answers `RuntimeFilePutAnswer` with exactly that size (`expired` for 410, `too_large` for 413).
   */
  async serveFileCommand(
    cmd: { id: string; kind: string; payload: Record<string, unknown> },
    opts: { baseUrl?: string; jwt?: string; ackAs?: string; body?: Uint8Array } = {},
  ): Promise<{ ok: boolean; error: string | null }> {
    const answer = (error: string | null) => {
      this.ack(cmd.id, error === null, error ?? undefined);
      return { ok: error === null, error };
    };
    if (opts.ackAs !== undefined) return answer(opts.ackAs);
    const baseUrl = opts.baseUrl ?? this.baseUrl;
    const jwt = opts.jwt ?? this.jwt;
    if (!baseUrl || !jwt) throw new Error("serveFileCommand: no base URL or device JWT for this link");
    if (cmd.kind === "session.file.read") {
      const read = SessionFileReadPayload.parse(cmd.payload);
      const body = opts.body;
      if (!body) throw new Error("serveFileCommand: a session.file.read needs the file's bytes (opts.body)");
      if (body.length > read.maxBytes) return answer(sessionFileAckError("too_large", String(body.length)));
      const res = await fetch(`${baseUrl}${RUNTIME_FILE_ROUTE}/${cmd.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${jwt}`, "content-type": "application/octet-stream" },
        body,
      });
      if (res.status === 410) return answer(sessionFileAckError("expired"));
      if (res.status === 413) return answer(sessionFileAckError("too_large"));
      if (res.status !== 200) return answer(sessionFileAckError("transfer_failed", `HTTP ${res.status}`));
      const put = RuntimeFilePutAnswer.safeParse(await res.json().catch(() => null));
      if (!put.success || put.data.sizeBytes !== body.length)
        return answer(sessionFileAckError("transfer_failed"));
      return answer(null);
    }
    if (cmd.kind !== "session.file.write") throw new Error(`serveFileCommand: unsupported kind ${cmd.kind}`);
    const payload = SessionFileWritePayload.parse(cmd.payload);
    const res = await fetch(`${baseUrl}${RUNTIME_FILE_ROUTE}/${cmd.id}`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    if (res.status === 410) return answer(sessionFileAckError("expired"));
    if (res.status !== 200) return answer(sessionFileAckError("transfer_failed", `HTTP ${res.status}`));
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== payload.sizeBytes || (payload.sha256 !== null && sha !== payload.sha256)) {
      return answer(sessionFileAckError("mismatch"));
    }
    return answer(null);
  }

  /**
   * Report what the device's runtimes offer (P-05); `isolatedServer` (07.16, D-19) and `browser` (07.13, PD-20) are
   * sent only when given.
   */
  capabilities(
    catalogs: unknown[],
    fullAccessOptIn = false,
    isolatedServer?: boolean,
    browser?: { version: 1; optIn: boolean },
  ) {
    this.send({
      type: "capabilities",
      catalogs,
      fullAccessOptIn,
      ...(isolatedServer !== undefined ? { isolatedServer } : {}),
      ...(browser ? { browser } : {}),
    });
  }

  /** Answer a `session.title` command (P-15); the ack follows separately. */
  titleResult(requestId: string, sessionId: string, title: string, model: string) {
    this.send({ type: "title.result", requestId, sessionId, title, model });
  }

  /**
   * 07.22 (D-07): answer a `project.create` command as the daemon does, before its ok ack (sent separately): the folder
   * it created (relative to its managed root) and its announcement. `project` defaults: no remote, branch `main`, git.
   */
  answerProjectCreate(
    requestId: string,
    project: {
      localId: string;
      name: string;
      gitRemote?: string | null;
      defaultBranch?: string | null;
      git?: boolean;
    },
    folder: string,
    suffixed = false,
  ) {
    this.send({
      type: "project.create.result",
      requestId,
      project: { gitRemote: null, defaultBranch: "main", git: true, ...project },
      folder,
      suffixed,
    });
  }

  /**
   * 07.11: report the runtimes' maintenance snapshot (PD-03). Defaults: Claude Code 2.1.300 native and current, Codex
   * 0.160.0 standalone and current, levels `automatic` from the config, the org level received.
   */
  maintenance(frame: Record<string, unknown> = {}) {
    this.send({
      type: "runtime.maintenance",
      runtimes: [
        maintenanceStatus(),
        maintenanceStatus({
          runtime: "codex",
          installedVersion: "0.160.0",
          method: "codex_standalone",
          location: "~/.codex/packages/standalone",
          updateCommand: "codex update",
          latestVersion: "0.160.0",
        }),
      ],
      runtimeInfo: [
        { id: "claude-code", installed: true, version: "2.1.300", loggedIn: true },
        { id: "codex", installed: true, version: "0.160.0", loggedIn: false },
      ],
      localLevel: "automatic",
      localLevelSource: "config",
      effectiveLevel: "automatic",
      orgLevelReceived: true,
      ...frame,
    });
  }

  /**
   * 07.11: report one update run phase (PD-03, PD-06). Defaults: a new run id, Claude Code, automatic, `started`,
   * 2.1.290 → candidate 2.1.300, native. Pass `phase: "finished"` with an `outcome`.
   */
  updateRun(frame: Record<string, unknown> = {}) {
    this.send({
      type: "runtime.update.run",
      runId: randomUUID(),
      runtime: "claude-code",
      trigger: "automatic",
      phase: "started",
      fromVersion: "2.1.290",
      toVersion: null,
      candidate: "2.1.300",
      method: "native",
      at: new Date().toISOString(),
      ...frame,
    });
  }

  seq = Date.now() * 1000;
  event(sessionId: string, event: Record<string, unknown>, localSeq = ++this.seq) {
    this.send({ type: "event", sessionId, localSeq, event: this.asDelivered(event) });
  }

  /** The same with the ids as given: a late event of an earlier delivery. */
  lateEvent(sessionId: string, event: Record<string, unknown>) {
    this.send({ type: "event", sessionId, localSeq: ++this.seq, event });
  }

  /** A runtime names a prompt as its last delivery wrote it. */
  private asDelivered(event: Record<string, unknown>) {
    const written = { ...event };
    for (const key of ["promptId", "intoPromptId"])
      if (typeof event[key] === "string")
        written[key] = this.delivered.get(event[key].toLowerCase()) ?? event[key];
    return written;
  }

  /**
   * 07.16 (Wave 0 helper): one whole turn of `promptId` as a runtime reports it: `prompt.started` →
   * `assistant.message` (`text`) → `prompt.completed`, each with a fresh `localSeq` (from `localSeq` when given).
   */
  emitTurn(workSessionId: string, turn: { promptId: string; text: string; localSeq?: number }) {
    if (turn.localSeq !== undefined) this.seq = Math.max(this.seq, turn.localSeq - 1);
    this.event(workSessionId, { type: "prompt.started", promptId: turn.promptId });
    this.event(workSessionId, { type: "assistant.message", messageId: randomUUID(), text: turn.text });
    this.event(workSessionId, {
      type: "prompt.completed",
      promptId: turn.promptId,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  }

  /** 07.16 (Wave 0 helper): the runtime asks for an approval (`approval.requested`, repo-relative `paths`). */
  emitApproval(
    workSessionId: string,
    a: { approvalId: string; tool: string; paths: string[]; summary?: string },
  ) {
    this.event(workSessionId, {
      type: "approval.requested",
      approvalId: a.approvalId,
      tool: a.tool,
      summary: a.summary ?? `${a.tool} ${a.paths.join(", ")}`.trim(),
      paths: a.paths,
    });
  }

  async close() {
    if (this.closed) return;
    await new Promise<void>((r) => {
      this.ws.once("close", () => r());
      this.ws.close();
    });
  }
}

/** 07.11: one runtime's maintenance status as a device reports it (`RuntimeMaintenanceStatus`), with overrides. */
export function maintenanceStatus(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runtime: "claude-code",
    installedVersion: "2.1.300",
    method: "native",
    location: "~/.local/bin",
    canUpdate: true,
    reason: null,
    updateCommand: "claude update",
    channel: "latest",
    latestVersion: "2.1.300",
    advisory: "current",
    installedCompatibility: "supported",
    candidateCompatibility: "supported",
    state: "idle",
    pendingSince: null,
    stale: false,
    lastRun: null,
    checkedAt: new Date().toISOString(),
    ...over,
  };
}

/**
 * 07.17.1: the device's own OCW runtime as a supervised service reports it (`RuntimeSelfStatus`), with overrides.
 * Defaults: 0.3.1 at build `1a2b3c4d5e6f`, supervised and able to update, idle, never checked.
 */
export function selfStatus(over: Partial<RuntimeSelfStatus> = {}): RuntimeSelfStatus {
  return {
    version: "0.3.1",
    build: "1a2b3c4d5e6f",
    supervised: true,
    canUpdate: true,
    reason: null,
    servedVersion: null,
    servedBuild: null,
    state: "idle",
    pendingSince: null,
    lastRun: null,
    checkedAt: null,
    ...over,
  };
}

/** A `ws` message as one Buffer (it may arrive as a Buffer, an ArrayBuffer or fragments). */
function asBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Matches the id of prompt `id` as a device gets it when the prompt is sent again: the same UUID in another writing
 * (`device/delivery-id.ts`), because a runtime drops a message whose id it has already had.
 */
export const sentAgain = (id: string) => ({
  asymmetricMatch: (seen: unknown) =>
    typeof seen === "string" && seen !== id && seen.toLowerCase() === id.toLowerCase(),
  toString: () => `sentAgain(${id})`,
});

export async function eventually<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await sleep(50);
  }
  throw new Error(`condition not met in time${last ? `: ${String(last)}` : ""}`);
}
