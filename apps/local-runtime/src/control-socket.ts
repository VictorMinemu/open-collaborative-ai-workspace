// Local control channel for the desktop shell: newline-delimited JSON over a Unix domain socket
// (`~/.ocw/runtime.sock`, mode 0600) or a named pipe on Windows. Never a TCP port.

import { chmod, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { RuntimeId, WorkBrowserTool, WorkSessionTool } from "@ocw/contracts";
import { z } from "zod";
import { errorMessage, type Logger, silentLogger } from "./logger.js";
import { SKILL_READ_TOOL } from "./session-tools/tools.js";

export const ControlRequestSchema = z.discriminatedUnion("cmd", [
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("status") }),
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("listProjects") }),
  z.object({
    id: z.union([z.string(), z.number()]).optional(),
    cmd: z.literal("addProject"),
    path: z.string().min(1),
    name: z.string().optional(),
  }),
  z.object({
    id: z.union([z.string(), z.number()]).optional(),
    cmd: z.literal("removeProject"),
    localId: z.string(),
  }),
  /**
   * Re-read runtime.json (ADR-0012: the Full access opt-in written by the desktop app or the CLI). Carries NO value:
   * the opt-in can only change through the file on this device; strict so a forged value is refused, not ignored.
   */
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("reloadConfig") }).strict(),
  /**
   * 07.11 (D-09, PD-08): a fresh check of the runtime CLIs (`ocw-runtime updates check`); answers the levels and each
   * runtime's status. Local only (never reachable from the server); carries no value; strict.
   */
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("runtimeCheck") }).strict(),
  /**
   * 07.11 (D-05, PD-08): "Update now" from this machine (`ocw-runtime updates now <runtime>`, the desktop app). Names
   * the runtime only; the command still comes from the on-device table. Local only; strict, so no other key is taken.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("runtimeUpdate"),
      runtime: RuntimeId,
    })
    .strict(),
  /**
   * 07.13.1 (D-07): the desktop app asks its daemon to hold every runtime gate before it quits to install an update
   * (`drain: false`: only if no turn runs now; `drain: true`, a click: close every gate at once and let the running
   * turns finish). Answers states and counts only. Local only (never reachable from the server, never a Device Link
   * frame); carries no host data; strict, so a missing `drain` or any other key is refused.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("appUpdateHold"),
      drain: z.boolean(),
    })
    .strict(),
  /**
   * 07.13.1 (D-07): the app's install was cancelled or failed: every gate the hold closed reopens at once. Review
   * CR-01: names the hold it ends (`holdId`, from the answer that started it), so a late release never reopens a newer
   * hold. Local only; no host data; strict, so a missing `holdId` or any other key is refused.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("appUpdateRelease"),
      holdId: z.uuid(),
    })
    .strict(),
  /**
   * Review WR-03: the desktop app asks the daemon it started to stop itself (as SIGTERM does: every session, CLI and
   * browser child stops), because on Windows a signal ends the daemon's process alone. Local only; carries no value;
   * strict. Refused unless `ocw-runtime run` gave the daemon its stop hook.
   */
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("shutdown") }).strict(),
  /**
   * Review WR-03: whether this daemon's executable or entry script lies inside `folder` (the desktop app's install
   * folder, which an update replaces). Answers a boolean only, never a path. Local only; strict, absolute folders only.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("runsFromFolder"),
      folder: z
        .string()
        .min(1)
        .max(4096)
        .refine((p) => isAbsolute(p)),
    })
    .strict(),
  /**
   * 07.18 (D-02, PD-11): re-read the Codex account slots (`ocw-runtime account add|remove` changed slots.json) and
   * re-send them to the server (`accounts.sync`). Local only (never reachable from the server); carries no value: the
   * slots come from the file on this device; strict, so a forged value is refused, not ignored.
   */
  z.object({ id: z.union([z.string(), z.number()]).optional(), cmd: z.literal("reloadAccounts") }).strict(),
  /**
   * 07.13 (PD-08): one Work Zone browser tool call from the Codex shim (`ocw-runtime browser-mcp`). Local only (never
   * reachable from the server). `token` is the session's 256-bit token from its 0600 `shim-token` file: it binds a shim
   * to its own session, and is not a boundary against other processes of the same OS user (Pitfall 5, ADR-0035). The
   * manager decides the call like any other; strict, so no other key is taken.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("browserCall"),
      session: z.uuid(),
      token: z.string().regex(/^[0-9a-f]{64}$/),
      tool: WorkBrowserTool,
      args: z.unknown(),
    })
    .strict(),
  /**
   * 07.13.1.1 (D-07, PD-08): the Codex `ocw_session` shim (`ocw-runtime session-mcp`) asks for its tool list before it
   * serves: the session's offered tools (`rename`, and `settle` while the grant offers it, 07.13.1.1.2 D-06), each with
   * its description (rename's with the naming rules). Local only (never reachable from the server).
   * `token` is the session's 256-bit token from its 0600 `<ocwHome>/run/sessions/<session>/shim-token`: it binds a shim
   * to its own session, and is not a boundary against other processes of the same OS user (Pitfall 5, ADR-0035).
   * Carries no host data; strict, so no other key is taken.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("sessionToolList"),
      session: z.uuid(),
      token: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict(),
  /**
   * 07.13.1.1 (D-07, PD-08): one `ocw_session` tool call from the Codex shim, with the same token. The session's relay
   * checks the token, then decides the call exactly as it decides a Claude call (turn, grant, once per turn, the title's
   * shape, the API). Local only; no host data; strict, a `WorkSessionTool` only (`rename`, `settle`), or 07.27's
   * daemon-local `skill_read` (D-57 answer (b)), which the relay answers from the session's bundle.
   */
  z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      cmd: z.literal("sessionToolCall"),
      session: z.uuid(),
      token: z.string().regex(/^[0-9a-f]{64}$/),
      tool: z.union([WorkSessionTool, z.literal(SKILL_READ_TOOL)]),
      args: z.unknown(),
    })
    .strict(),
]);
export type ControlRequest = z.infer<typeof ControlRequestSchema>;

export type ControlHandler = (req: ControlRequest) => Promise<unknown>;

export function controlSocketPath(home: string): string {
  return process.platform === "win32" ? "\\\\.\\pipe\\ocw-runtime" : join(home, "runtime.sock");
}

export class ControlSocketServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly log: Logger;

  constructor(
    private readonly path: string,
    private readonly handler: ControlHandler,
    logger?: Logger,
  ) {
    this.log = logger ?? silentLogger;
  }

  async listen(): Promise<void> {
    if (process.platform !== "win32") await unlink(this.path).catch(() => undefined); // stale socket
    const server = createServer((socket) => this.onConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") await chmod(this.path, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") await unlink(this.path).catch(() => undefined);
  }

  private onConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) {
        socket.destroy();
        return;
      }
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) void this.handleLine(socket, line);
        idx = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let id: string | number | undefined;
    try {
      const raw = JSON.parse(line) as unknown;
      const maybeId = (raw as { id?: unknown } | null)?.id;
      if (typeof maybeId === "string" || typeof maybeId === "number") id = maybeId;
      const req = ControlRequestSchema.parse(raw);
      const result = await this.handler(req);
      this.reply(socket, { id, ok: true, result });
    } catch (err) {
      this.log.debug("control request failed", { error: errorMessage(err) });
      this.reply(socket, {
        id,
        ok: false,
        error: err instanceof z.ZodError ? "invalid request" : errorMessage(err),
      });
    }
  }

  private reply(socket: Socket, body: unknown): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(body)}\n`);
  }
}

/** Client helper (used by the CLI and tests): send one request, await one response line. */
export function controlRequest(
  path: string,
  req: ControlRequest,
  timeoutMs = 10_000,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("control socket timeout"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(req)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx < 0) return;
      clearTimeout(timer);
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, idx)) as { ok: boolean; result?: unknown; error?: string });
      } catch (err) {
        reject(err);
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
