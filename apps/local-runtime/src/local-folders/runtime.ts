import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { type FolderCapabilities, FolderCommand, type ServerToDeviceFrame } from "@ocw/contracts";
import { serveFolderChannel } from "@ocw/contracts/folder-channel";
import {
  type FolderAuthorityReply,
  type FolderAuthorityRequest,
  FolderDesktopIdentity,
} from "@ocw/contracts/folder-native";
import { FolderPairingId } from "../desktop-identity.js";
import { bundledFolderHelper } from "./artifact.js";
import { FolderCommands, type FolderConnection, type FolderHandlers } from "./commands.js";
import { FolderConsent } from "./consent.js";
import { FolderFault, type FolderHelper } from "./native.js";
import { type FolderPairing, FolderRoots } from "./roots.js";
import { applySourceCommand } from "./source.js";
import { loadState, privateDirectory, saveState } from "./state.js";

type Welcome = Extract<ServerToDeviceFrame, { type: "welcome" }>;
interface Options {
  home: string;
  serverUrl: string;
  channelSecret: string;
  pairingId: string;
  expected: { deviceId: string; organizationId: string; ownerId?: string };
  isCurrentBearer: (value: string) => boolean;
  projects: () => string[];
  connected: () => boolean;
  jwt: () => Promise<string>;
  busy: <T>(fn: () => Promise<T>) => Promise<T>;
  handlers?: FolderHandlers;
}
export interface FolderContext {
  identity: FolderDesktopIdentity;
  commands: FolderCommands;
  connection: FolderConnection;
  relay?: import("./relay.js").FolderRelay;
}
/** A fixed path on the same workspace, a short-lived JWT only and no redirected
 * or unbounded responses. Errors deliberately discard the remote body. */
export async function requestFolderApi(
  serverUrl: string,
  jwt: string,
  linkId: string,
  route: string,
  body?: unknown,
  signal?: AbortSignal,
) {
  const u = new URL(serverUrl);
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || !/^[a-z0-9/-]*$/.test(route))
    throw new FolderFault("invalid");
  u.pathname = u.pathname.replace(/\/$/, "") + "/api/v1/runtime/local-folders" + (route ? "/" + route : "");
  u.search = "";
  u.hash = "";
  const limit = AbortSignal.timeout(
    route.startsWith("handoffs/") && route.endsWith("/complete") ? 65000 : 5000,
  );
  const result = await fetch(u, {
    method: body === undefined ? "GET" : "POST",
    redirect: "error",
    credentials: "omit",
    signal: signal ? AbortSignal.any([limit, signal]) : limit,
    headers: {
      authorization: "Bearer " + jwt,
      "x-ocw-folder-link": linkId,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!result.ok || !result.body) {
    await result.body?.cancel();
    throw new FolderFault(
      result.status === 409 ? (route === "snapshots/start" ? "busy" : "stale") : "denied",
    );
  }
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of result.body) {
    n += chunk.byteLength;
    if (n > 2 * 1024 * 1024) throw new FolderFault("limit");
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}
export class FolderRuntime {
  private closed = false;
  private link = new AbortController();

  private get active() {
    return !this.closed && !this.pipe.destroyed && !this.pipe.readableEnded && !this.pipe.writableEnded;
  }
  private epoch = 0;
  private context?: FolderContext;
  private consent?: FolderConsent;
  private ready: Promise<void> = Promise.resolve();
  private closePipe?: () => void;
  private readonly directory: string;
  private readonly pairingId: string;
  private readonly origin: string;
  private constructor(
    private opts: Options,
    private helper: FolderHelper,
    private pipe: Socket,
  ) {
    this.directory = join(opts.home, "folders");
    this.origin = new URL(opts.serverUrl).toString();
    this.pairingId = FolderPairingId.parse(opts.pairingId);
  }
  private matches(ids: Pick<FolderPairing, "deviceId" | "organizationId" | "ownerId">) {
    const { expected } = this.opts;
    return (
      ids.deviceId === expected.deviceId &&
      ids.organizationId === expected.organizationId &&
      (!expected.ownerId || ids.ownerId === expected.ownerId)
    );
  }
  private validJwt(jwt: string) {
    return !!jwt && jwt !== this.opts.channelSecret && this.opts.isCurrentBearer(jwt);
  }
  static async create(opts: Options) {
    // The launcher's private pipe: a socket pair on POSIX, a named pipe (FIFO to libuv) on Windows.
    const launch = fstatSync(3);
    if (!launch.isSocket() && !(process.platform === "win32" && launch.isFIFO())) return null;
    const socket = new Socket({ fd: 3, readable: true, writable: true });
    socket.on("error", () => socket.destroy());
    try {
      const helper = await bundledFolderHelper();
      if (!helper) {
        socket.destroy();
        return null;
      }
      return await FolderRuntime.fromLaunch(opts, helper, socket);
    } catch {
      socket.destroy();
      return null;
    }
  }
  /** Construct once from the launcher's inherited pipe. No operation can
   * replace this descriptor or give a closed runtime a new launch secret. */
  static async fromLaunch(opts: Options, helper: FolderHelper, socket: Socket) {
    const runtime = new FolderRuntime(opts, helper, socket);
    const retire = () => runtime.close();
    socket.once("end", retire);
    socket.once("error", retire);
    socket.once("close", retire);
    await privateDirectory(runtime.directory);
    const previous = await loadState(
      runtime.directory,
      runtime.pairingId + ".json",
      FolderDesktopIdentity.pick({ ownerId: true, deviceId: true, organizationId: true }),
    );
    if (previous) {
      if (!runtime.matches(previous)) throw new FolderFault("denied");
      const offline: FolderConnection = {
        linkId: "",
        current: () => false,
        request: async () => {
          throw new FolderFault("offline");
        },
      };
      const commands = new FolderCommands(runtime.roots(previous), offline);
      await commands.recover();
    }
    if (!runtime.active) throw new FolderFault("offline");
    runtime.closePipe = serveFolderChannel(
      socket,
      opts.channelSecret,
      (body) => {
        const epoch = runtime.epoch;
        return opts.busy(() => runtime.native(body, epoch));
      },
      retire,
    );
    return runtime;
  }
  private roots(ids: Pick<FolderPairing, "organizationId" | "ownerId" | "deviceId">) {
    const { deviceId, organizationId, ownerId } = ids;
    return new FolderRoots(
      this.opts.home,
      { deviceId, organizationId, ownerId, pairingId: this.pairingId, origin: this.origin },
      this.helper,
      this.opts.projects,
    );
  }
  get capabilities(): FolderCapabilities | undefined {
    return this.active ? { source: { version: 1, write: true } } : undefined;
  }
  private retireRequests() {
    this.epoch++;
    this.consent = undefined;
    this.ready = Promise.resolve();
    this.link.abort();
  }
  disconnect() {
    this.retireRequests();
    // An intact private pipe can still narrow a cached grant offline. A new
    // consent session cannot redeem tickets prepared on the previous link.
    const ctx = this.context;
    const epoch = this.epoch;
    if (ctx && this.active) this.consent = new FolderConsent(ctx, () => this.active && this.epoch === epoch);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.context = undefined;
    this.retireRequests();
    this.closePipe?.();
  }
  welcome(frame: Welcome) {
    if (!this.active) return;
    this.retireRequests();
    const epoch = this.epoch;
    const linkId = frame.folderLinkId;
    this.context = undefined;
    if (!linkId) return;
    this.link = new AbortController();
    const { signal } = this.link;
    const current = () => this.active && this.epoch === epoch && this.opts.connected();
    const connection: FolderConnection = {
      linkId,
      current,
      request: async (route, body) => {
        if (!current()) throw new FolderFault("offline");
        const token = await this.opts.jwt();
        if (!current() || !this.validJwt(token)) throw new FolderFault("offline");
        const reply = await requestFolderApi(this.opts.serverUrl, token, linkId, route, body, signal);
        if (!current()) throw new FolderFault("offline");
        return reply;
      },
    };
    this.ready = this.opts
      .busy(async () => {
        const identity = FolderDesktopIdentity.parse(await connection.request("identity"));
        if (
          identity.deviceId !== frame.deviceId ||
          identity.organizationId !== frame.organizationId ||
          !this.matches(identity) ||
          !current()
        )
          return;
        const { organizationId, deviceId, ownerId } = identity;
        const roots = this.roots(identity);
        const relay = {
          ...connection,
          serverUrl: this.opts.serverUrl,
          fetcher: (url: URL, init: RequestInit) =>
            fetch(url, {
              ...init,
              signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
            }),
          jwt: async () => {
            const jwt = await this.opts.jwt();
            if (!current() || !this.validJwt(jwt)) throw new FolderFault("offline");
            return jwt;
          },
        };
        const commands = new FolderCommands(roots, connection, {
          ...this.opts.handlers,
          directed: this.opts.handlers?.directed ?? ((cmd) => applySourceCommand(roots, relay, cmd)),
        });
        await saveState(this.directory, this.pairingId + ".json", { deviceId, organizationId, ownerId });
        if (!current()) return;
        await commands.synchronize();
        if (current()) {
          const ctx = { identity, commands, connection, relay };
          this.context = ctx;
          this.consent = new FolderConsent(
            ctx,
            () => this.active && this.epoch === epoch && this.context === ctx,
          );
        }
      })
      .catch(() => {
        if (current()) this.context = undefined;
      });
  }
  async handle(id: string, payload: unknown) {
    const epoch = this.epoch;
    const cmd = FolderCommand.safeParse(payload);
    if (!this.active || !cmd.success || cmd.data.operationId !== id) return false;
    await this.ready;
    const ctx = this.context;
    if (!ctx || this.epoch !== epoch || !ctx.connection.current()) return false;
    const handled = await this.opts.busy(() => ctx.commands.handle(cmd.data)).catch(() => false);
    return handled && this.epoch === epoch && this.context === ctx && ctx.connection.current();
  }
  private async native(body: FolderAuthorityRequest, epoch: number): Promise<FolderAuthorityReply> {
    const unavailable = { kind: "refused", code: "unavailable" } as const;
    await this.ready;
    const consent = this.consent;
    if (!this.active || this.epoch !== epoch || !consent) return unavailable;
    const result = await consent.handle(body);
    return this.active && this.epoch === epoch && this.consent === consent ? result : unavailable;
  }
}
