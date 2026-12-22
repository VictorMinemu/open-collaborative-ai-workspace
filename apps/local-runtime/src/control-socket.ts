import { ConnectorCallFrame, LocalControlCommand, LocalControlRequest, OcwMcpCall } from "@ocw/contracts";
import {
  controlExchange,
  controlListener,
  type LocalControlAuthority,
} from "@ocw/contracts/local-control-proof";
// Local control channel for the desktop shell: newline-delimited JSON over a Unix domain socket
// (`~/.ocw/runtime.sock`, mode 0600) or a named pipe on Windows. Never a TCP port.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import {
  type ConfirmPromptOrigin,
  LOCAL_CONTROL_ACTION_MS,
  LOCAL_CONTROL_REPLY_BYTES,
  LOCAL_CONTROL_REQUEST_BYTES,
} from "@ocw/contracts";
import { ocwHome } from "./config.js";
import { serviceControlAuthority } from "./control-secret.js";
import type { DeviceLink } from "./device-link.js";
import {
  assertControlPresent,
  assertIsolatedWorker,
  claimControlOwner,
  controlSocketPath,
  controlWitness,
  exchangeControl,
  exchangeControlFrames,
  type InstallationLease,
  unixControlHome,
} from "./singleton.js";

export { controlSocketPath };

import { WorkBrowserTool, WorkSessionTool } from "@ocw/contracts";
import { z } from "zod";
import type { Logger } from "./logger.js";
import { SKILL_READ_TOOL } from "./session-tools/tools.js";

const shim = {
  id: z.union([z.string(), z.number()]).optional(),
  session: z.uuid(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
};
const workspace = { ...shim, project: z.string().regex(/^[a-f0-9]{64}$/), generation: z.uuid() };
// 07.42: the author's tool set and not a generation, which is new for every prompt.
const connectors = { ...shim, project: workspace.project, digest: z.string().regex(/^[a-f0-9]{64}$/) };

// Each command belongs to exactly one local shim family. The owning relay
// checks the live session and grant on every request, including legacy lists.
export const ToolRequestSchema = z.discriminatedUnion("cmd", [
  z.strictObject({ ...shim, cmd: z.literal("browserCall"), tool: WorkBrowserTool, args: z.unknown() }),
  z.strictObject({ ...shim, cmd: z.literal("sessionToolList") }),
  z.strictObject({
    ...shim,
    cmd: z.literal("sessionToolCall"),
    tool: z.union([WorkSessionTool, z.literal(SKILL_READ_TOOL)]),
    args: z.unknown(),
  }),
  z.strictObject({ ...workspace, cmd: z.literal("workspaceToolList") }),
  z.strictObject({ ...workspace, cmd: z.literal("workspaceToolCall"), call: OcwMcpCall }),
  z.strictObject({ ...connectors, cmd: z.literal("connectorToolList") }),
  z.strictObject({
    ...connectors,
    cmd: z.literal("connectorToolCall"),
    name: ConnectorCallFrame.shape.name,
    arguments: ConnectorCallFrame.shape.arguments,
  }),
]);
export type ToolRequest = z.infer<typeof ToolRequestSchema>;
const families = {
  browserCall: "browser",
  sessionToolList: "session",
  sessionToolCall: "session",
  workspaceToolList: "workspace",
  workspaceToolCall: "workspace",
  connectorToolList: "connectors",
  connectorToolCall: "connectors",
} as const satisfies Record<ToolRequest["cmd"], string>;

export const ToolFrame = z
  .strictObject({
    type: z.literal("tool"),
    version: z.literal(1),
    id: z.uuid(),
    role: z.enum(["browser", "session", "workspace", "connectors"]),
    deadline: z.int().positive(),
    request: ToolRequestSchema,
  })
  .refine(({ role, request }) => role === families[request.cmd] && !Object.hasOwn(request, "id"));

const ToolAnswer = z.discriminatedUnion("ok", [
  z.strictObject({ id: z.uuid(), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(false),
    error: z.enum([
      "not allowed",
      "invalid request",
      "tool unavailable",
      "runtime busy",
      "response too large",
    ]),
  }),
]);

type ToolFamily = (typeof families)[keyof typeof families];
type ToolFor<F extends ToolFamily> = Extract<
  ToolRequest,
  {
    cmd: {
      [C in keyof typeof families]: (typeof families)[C] extends F ? C : never;
    }[keyof typeof families];
  }
>;

/** One family, one attempt, one fresh request ID. Both peers validate the
 * command against the family. The relay still decides the live grant. */
export function toolControlClient<F extends ToolFamily>(role: F, maximum = LOCAL_CONTROL_REPLY_BYTES) {
  return async (path: string, request: ToolFor<F>, timeoutMs: number, signal?: AbortSignal) => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > LOCAL_CONTROL_ACTION_MS)
      throw new Error("invalid request");
    const input = ToolFrame.safeParse({
      type: "tool",
      version: 1,
      id: randomUUID(),
      role,
      deadline: Date.now() + timeoutMs,
      request,
    });
    if (!input.success) throw new Error("invalid request");
    const reply = await exchangeControl(path, input.data, timeoutMs, signal, maximum);
    const checked = ToolAnswer.safeParse(reply);
    if (!checked.success || checked.data.id !== input.data.id || Date.now() >= input.data.deadline)
      throw new Error("tool unavailable");
    return checked.data;
  };
}

export const ControlRequestSchema = z
  .discriminatedUnion("cmd", [...LocalControlRequest.options, ...ToolRequestSchema.options])
  .refine((req) => req.cmd !== "runsFromFolder" || isAbsolute(req.folder));
export type ControlRequest = z.infer<typeof ControlRequestSchema>;
export type ControlHandler = (req: ControlRequest, signal?: AbortSignal) => Promise<unknown>;
type ToolHandler = (req: ToolRequest, signal: AbortSignal) => Promise<unknown>;
type WorkerRequest =
  | Extract<ToolRequest, { cmd: "sessionToolList" }>
  | (Extract<ToolRequest, { cmd: "sessionToolCall" }> & { tool: typeof SKILL_READ_TOOL });
function workerRequest(request: ControlRequest): request is WorkerRequest {
  return (
    request.cmd === "sessionToolList" ||
    (request.cmd === "sessionToolCall" && request.tool === SKILL_READ_TOOL)
  );
}
interface DaemonRoutes {
  management: (req: LocalControlCommand, signal: AbortSignal) => Promise<unknown>;
  tools: ToolHandler;
}
type CombinedListener = { authority: LocalControlAuthority; tools: ToolHandler };

/** The protected handoff supplies the pairing. Only the two opaque IDs reach the link. */
export async function confirmWorkspaceOrigin(
  request: ConfirmPromptOrigin,
  signal: AbortSignal,
  current: {
    serverUrl: string;
    recovery: Pick<ConfirmPromptOrigin, "organizationId" | "deviceId" | "ownerUserId" | "generation">;
    link: DeviceLink;
  },
) {
  const { recovery, serverUrl, link } = current;
  if (
    signal.aborted ||
    request.workspaceHash !== createHash("sha256").update(new URL(serverUrl).origin).digest("hex") ||
    request.deviceId !== recovery.deviceId ||
    request.ownerUserId !== recovery.ownerUserId ||
    request.organizationId !== recovery.organizationId ||
    request.generation !== recovery.generation
  )
    throw new Error("Prompt origin unavailable");
  return link.confirmPromptOrigin(request, signal);
}
const readLine = (bytes: Buffer) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as unknown;
const invalid = { ok: false, error: "invalid request" } as const;

// The adapter's namespace exposes no compiler or native control executable.
// It receives a fresh private root before the adapter starts. Publish a link to
// a private listener without replacing an existing entry. libuv owns only the
// throwaway bind name and can never unlink a later public listener on close.
async function workerOwner(path: string): Promise<Awaited<ReturnType<typeof claimControlOwner>>> {
  assertIsolatedWorker();
  const root = unixControlHome(path);
  const sockets = new Set<Socket>();
  let server: Server | undefined;
  let generation: bigint | undefined;
  const published: string[] = [];
  const current = () => {
    try {
      const dir = unixControlHome(path);
      return (
        dir.dev === root.dev &&
        dir.ino === root.ino &&
        published.length === 2 &&
        published.every((file) => {
          const info = lstatSync(file, { bigint: true });
          return (
            info.dev === dir.dev &&
            info.ino === generation &&
            info.uid === root.uid &&
            info.isSocket() &&
            info.nlink === 2n &&
            (info.mode & 0o7777n) === 0o600n
          );
        })
      );
    } catch {
      return false;
    }
  };
  const close = async () => {
    for (const peer of sockets) peer.destroy();
    const listener = server;
    server = undefined;
    if (listener?.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
    for (const file of published.splice(0).reverse()) {
      try {
        const entry = lstatSync(file, { bigint: true });
        if (entry.dev === root.dev && entry.ino === generation && entry.isSocket()) unlinkSync(file);
      } catch {
        /* Never remove a replacement or search for a moved name. */
      }
    }
  };
  return {
    close,
    async listen(handler) {
      const temporary = mkdtempSync(join(dirname(path), "w-"));
      const bind = join(temporary, "s");
      const listener = createServer((peer) => {
        if (!current() || sockets.size >= 24) {
          peer.destroy();
          return;
        }
        const controller = new AbortController();
        sockets.add(peer);
        peer.on("close", () => {
          sockets.delete(peer);
          controller.abort();
        });
        peer.on("error", () => peer.destroy());
        let pending = false;
        const deadline = setTimeout(() => peer.destroy(), 5000);
        peer.once("close", () => clearTimeout(deadline));
        let bytes: Buffer = Buffer.alloc(0);
        peer.on("data", (part: Buffer) => {
          if (pending || bytes.length + part.length > LOCAL_CONTROL_REQUEST_BYTES + 1) {
            peer.destroy();
            return;
          }
          bytes = bytes.length ? Buffer.concat([bytes, part]) : part;
          const end = bytes.indexOf(10);
          if (end < 0) return;
          if (end !== bytes.length - 1 || !current()) {
            peer.destroy();
            return;
          }
          pending = true;
          clearTimeout(deadline);
          peer.setTimeout(300_000, () => peer.destroy());
          void handler(bytes.subarray(0, end), controller.signal)
            .then((reply) => {
              const answer = JSON.stringify(reply);
              if (!current() || Buffer.byteLength(answer) > LOCAL_CONTROL_REPLY_BYTES) {
                peer.destroy();
                return;
              }
              peer.end(`${answer}\n`);
            })
            .catch(() => peer.destroy());
        });
      });
      server = listener;
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once("error", reject);
          listener.listen({ path: bind }, resolve);
        });
        chmodSync(bind, 0o600);
        const entry = lstatSync(bind, { bigint: true });
        if (!entry.isSocket() || entry.uid !== root.uid || entry.dev !== root.dev || entry.nlink !== 1n)
          throw new Error();
        generation = entry.ino;
        for (const file of [controlWitness(path, entry), path]) {
          linkSync(bind, file);
          published.push(file);
        }
        unlinkSync(bind);
        if (!current()) throw new Error();
      } catch {
        await close();
        throw new Error("worker control unavailable");
      } finally {
        try {
          rmdirSync(temporary);
        } catch {
          /* Never recurse into user-provided content. */
        }
      }
    },
  };
}
export class ControlSocketServer {
  private opening?: ReturnType<typeof claimControlOwner>;

  /** The private adapter has no installation management route. */
  static folderWorker(
    path: string,
    handler: (request: WorkerRequest, signal: AbortSignal) => Promise<unknown>,
  ) {
    return new ControlSocketServer(
      path,
      async (request, signal) => {
        if (!signal || !workerRequest(request)) throw new Error("invalid request");
        return handler(request, signal);
      },
      undefined,
      "folder-worker",
    );
  }

  /** Both routes share the one verified listener. Management has no shim
   * credentials. The scoped route accepts only tools checked by their owner. */
  static daemon(
    path: string,
    authority: LocalControlAuthority,
    routes: DaemonRoutes,
    logger?: Logger,
    lease?: InstallationLease,
  ) {
    return new ControlSocketServer(
      path,
      async (req, signal) => {
        if (!signal || "token" in req) throw new Error("invalid request");
        if (
          req.cmd === "confirmPromptOrigin" &&
          (authority.control()?.kind !== "desktop-control-v1" || authority.instanceId !== req.instanceId)
        )
          throw new Error("Prompt origin unavailable");
        if (
          req.cmd === "sessionEditor" &&
          (authority.control()?.kind !== "desktop-control-v1" || authority.instanceId !== req.instanceId)
        )
          throw new Error("Editor unavailable");
        return routes.management(req, signal);
      },
      logger,
      { authority, tools: routes.tools },
      lease,
    );
  }

  constructor(
    private readonly path: string,
    private readonly handler: ControlHandler,
    _logger?: Logger,
    private readonly role: "tools" | "folder-worker" | LocalControlAuthority | CombinedListener = "tools",
    private readonly lease?: InstallationLease,
  ) {}

  async listen(): Promise<void> {
    if (this.opening) throw new Error("runtime control already active");
    this.lease?.check();
    if (this.lease && this.lease.path !== this.path) throw new Error("runtime control unavailable");
    const opening =
      this.role === "folder-worker"
        ? workerOwner(this.path)
        : this.lease
          ? Promise.resolve(this.lease)
          : claimControlOwner(this.path);
    this.opening = opening;
    try {
      const owner = await opening;
      if (this.opening !== opening) throw new Error("runtime control stopped");
      if (this.role === "tools" || this.role === "folder-worker") {
        await owner.listen((bytes, signal) => this.handleLine(bytes, signal, this.handler));
      } else if ("authority" in this.role) {
        const { authority, tools } = this.role;
        const management = controlListener(authority, this.handler);
        // Commit a connection to a single protocol from the first frame.
        // A rejected management exchange never enters the legacy tool path.
        const channels = new WeakMap<AbortSignal, "management" | "tool">();
        await owner.listen(async (bytes, signal) => {
          const selected = channels.get(signal);
          if (selected === "management") return management.handle(bytes, signal);
          if (selected === "tool") return invalid;
          channels.set(signal, "tool");
          let raw: unknown;
          try {
            raw = readLine(bytes);
          } catch {
            return invalid;
          }
          if (raw && typeof raw === "object" && "type" in raw && raw.type === "begin") {
            channels.set(signal, "management");
            return management.handle(bytes, signal);
          }
          return this.handleLine(bytes, signal, tools, raw);
        }, "connection");
      } else {
        // An editor request belongs only to the supervised combined management route.
        const listener = controlListener(this.role, (req, signal) => {
          if (req.cmd === "sessionEditor") throw new Error("Editor unavailable");
          return this.handler(req, signal);
        });
        await owner.listen(listener.handle, "connection");
      }
    } catch (err) {
      if (this.opening === opening) this.opening = undefined;
      if (!this.lease)
        await opening.then(
          (owner) => owner.close(),
          () => undefined,
        );
      throw err;
    }
  }

  async close(): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    if (opening && !this.lease)
      await opening.then(
        (owner) => owner.close(),
        () => undefined,
      );
  }

  private async handleLine(bytes: Buffer, signal: AbortSignal, tools: ToolHandler, parsed?: unknown) {
    let id: string | number | undefined;
    let request: ToolRequest;
    let deadline: number | undefined;
    try {
      const raw = parsed ?? readLine(bytes);
      if (!raw || typeof raw !== "object") return invalid;
      if ("id" in raw && (typeof raw.id === "string" || typeof raw.id === "number")) id = raw.id;
      if ("type" in raw) {
        const frame = ToolFrame.parse(raw);
        deadline = frame.deadline;
        request = { ...frame.request, id: frame.id };
      } else {
        // Older shims only sent their exact tool command and session grant.
        request = ToolRequestSchema.parse(raw);
      }
    } catch {
      return { id, ...invalid };
    }
    if (this.role === "folder-worker" && !workerRequest(request)) return { id, ...invalid };
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (
      signal.aborted ||
      (remaining !== undefined && (remaining <= 0 || remaining > LOCAL_CONTROL_ACTION_MS))
    )
      return { id, ...invalid };
    // A connection outlives a completed call. Retire its listener before
    // replying, while still cancelling work on a live disconnect or expiry.
    const action = new AbortController();
    const cancel = () => action.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = remaining === undefined ? undefined : setTimeout(cancel, remaining);
    try {
      const result = await tools(request, action.signal);
      if (action.signal.aborted || (deadline !== undefined && Date.now() >= deadline))
        return { id, ok: false, error: "tool unavailable" };
      return { id, ok: true, result };
    } catch (err) {
      // Only fixed refusals belong on a tool connection. No SDK error,
      // session contents or private file names enter a diagnostic.
      const error =
        err instanceof Error && err.message === "not allowed"
          ? "not allowed"
          : err instanceof SyntaxError || err instanceof z.ZodError || request.cmd.startsWith("workspaceTool")
            ? "invalid request"
            : "tool unavailable";
      return { id, ok: false, error };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
}

export type ServiceControlClient = (
  path: string,
  request: LocalControlCommand,
  timeoutMs?: number,
) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

/** Keep an unverified endpoint distinct from a missing one. Only a missing
 * endpoint allows callers to switch to local, offline operations. */
export function serviceControlClient(home: string): ServiceControlClient {
  return async (path, request, timeoutMs = 10_000) => {
    if (controlSocketPath(home) !== path) throw new Error("runtime control unavailable");
    const command = LocalControlCommand.safeParse(request);
    if (!command.success) return { ok: false, error: "invalid request" };
    assertControlPresent(path);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("invalid request");
    const budget = Math.min(timeoutMs, LOCAL_CONTROL_ACTION_MS);
    const deadline = Date.now() + budget;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("runtime did not answer")), budget);
    });
    const authority = await Promise.race([serviceControlAuthority(home), timeout]).finally(() =>
      clearTimeout(timer),
    );
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("runtime did not answer");
    // Only the initial absence check can authorize offline handling. A live
    // endpoint that disappears mid-probe has an inconclusive owner.
    const response = await authenticatedControlRequest(authority)(path, command.data, remaining).catch(() => {
      throw new Error("runtime did not answer");
    });
    return response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error };
  };
}

/** Preserve the local caller signature. Old shims are limited to the tool
 * schema, and all management callers use the protected service provider. */
export async function controlRequest(
  path: string,
  req: ControlRequest,
  timeoutMs = 10_000,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const validated = ControlRequestSchema.safeParse(req);
  if (!validated.success) return { ok: false, error: "invalid request" };
  if ("token" in validated.data) return exchangeControl(path, validated.data, timeoutMs);
  return serviceControlClient(process.platform === "win32" ? ocwHome() : dirname(path))(
    path,
    validated.data,
    timeoutMs,
  );
}

/** Bind the authority once. A failed proof never retries on the legacy transport. */
export function authenticatedControlRequest(source: LocalControlAuthority) {
  return async (path: string, command: LocalControlCommand, timeoutMs = 10_000, signal?: AbortSignal) => {
    const exchange = controlExchange(source, command, timeoutMs);
    return exchangeControlFrames(path, exchange, timeoutMs, signal);
  };
}
