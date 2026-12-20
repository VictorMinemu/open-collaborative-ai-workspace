// The Codex side of the session's own tools (07.13.1.1 D-07, PD-08; ADR-0047): `ocw-runtime session-mcp`, the
// `ocw_session` stdio MCP server a Codex app-server starts for a session whose payloads carry `sessionTools`
// (`-c mcp_servers.ocw_session.*`, codex-runtime.ts). The 07.13 browser bridge's second transport.
//
// - It decides nothing: its tools and their descriptions come from the daemon when it starts (`sessionToolList`:
//   `rename` with the naming rules, and `settle` while the grant offers it, 07.13.1.1.2 D-06), and every call becomes
//   one `sessionToolCall { session, token, tool, args }` on the daemon's local control socket (a Unix socket / named
//   pipe, 0600). The session's relay decides it exactly as it decides a Claude call. The list is the one at start: a
//   later grant change waits for the next app-server start, and the relay refuses a `settle` its turn may not make.
// - It never listens: stdio towards Codex, one outgoing local connection per request towards the daemon.
// - Its env names the session and the session's token FILE (never the token: argv and env are visible to `ps`). The
//   file must be the session's own `<ocwHome>/run/sessions/<session>/shim-token`; otherwise the shim exits before
//   serving.
// - stdout carries MCP frames only; diagnostics go to stderr in fixed words (no path, no token, no title, no rule).
// - 07.27 (D-24, D-57 answer (b)): while the session has skills the daemon also lists the daemon-local `skill_read`
//   (a skill's file from the session's bundle, answered by the relay with no API round trip).

import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WORK_SESSION_MCP_SERVER, WorkSessionTool } from "@ocw/contracts";
import { z } from "zod";
import { SHIM_TOKEN_FILE } from "../browser/shim-token.js";
import { ocwHome } from "../config.js";
import { controlSocketPath, toolControlClient } from "../control-socket.js";
import type { SessionToolResult } from "../runtime.js";
import { RUNTIME_VERSION } from "../version.js";
import {
  notAvailableResult,
  SESSION_SERVER_INSTRUCTIONS,
  SKILL_READ_TOOL,
  SkillReadInput,
  type SkillReadTool,
  skillReadRefusal,
  WORK_SESSION_TOOL_TABLE,
} from "./tools.js";

/** The env names the Codex runtime sets for the shim (`mcp_servers.ocw_session.env`), beside `OCW_HOME`. */
export const SESSION_SHIM_SESSION_ENV = "OCW_SESSION_TOOLS_SESSION";
export const SESSION_SHIM_TOKEN_FILE_ENV = "OCW_SESSION_TOOLS_TOKEN_FILE";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/;
/** One call's socket budget: the relay's own 15 s with room for the round trip (Codex waits 30 s). */
const CALL_TIMEOUT_MS = 30_000;
/** The tool list before serving. */
const LIST_TIMEOUT_MS = 10_000;
const sessionControlCall = toolControlClient("session");

export class SessionMcpShimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionMcpShimError";
  }
}

export interface SessionMcpShimIo {
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: Writable;
  stderr?: Writable;
}

export interface SessionShimConfig {
  session: string;
  token: string;
  socket: string;
}

/** The relay's `SessionToolResult` (text only); anything else is refused. */
const ShimAnswer = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
  isError: z.boolean(),
});

/** The relay's `shimList` answer: the session's offered tools with their descriptions. */
const ListAnswer = z.array(z.object({ name: z.string(), description: z.string().min(1) }));

/** Reads the shim's env and its token file; throws `SessionMcpShimError` (fixed words) when either is not valid. */
export async function readSessionShimConfig(env: NodeJS.ProcessEnv): Promise<SessionShimConfig> {
  const session = env[SESSION_SHIM_SESSION_ENV]?.trim() ?? "";
  const file = env[SESSION_SHIM_TOKEN_FILE_ENV]?.trim() ?? "";
  if (!UUID.test(session)) throw new SessionMcpShimError("the session is not valid");
  const home = ocwHome(env);
  const expected = join(home, "run", "sessions", session, SHIM_TOKEN_FILE);
  // Only the session's own token file, never a path elsewhere (a link or a directory counts as missing).
  if (!isAbsolute(file) || resolve(file) !== expected) {
    throw new SessionMcpShimError("the session token file is not valid");
  }
  let token = "";
  try {
    const st = await lstat(expected);
    if (st.isFile()) token = (await readFile(expected, "utf8")).trim();
  } catch {
    token = "";
  }
  if (!TOKEN.test(token)) throw new SessionMcpShimError("the session token file is not valid");
  return { session, token, socket: controlSocketPath(home) };
}

const asMcp = (r: SessionToolResult) => ({
  content: r.content.map((c) => ({ type: "text" as const, text: c.text })),
  isError: r.isError,
});

/** One tool as the daemon lists it for the session. */
export interface ListedSessionTool {
  name: WorkSessionTool | SkillReadTool;
  description: string;
}

/** A tool's own `not_available` answer (the API-decided tools' sentence, or `skill_read`'s). */
function unavailable(name: WorkSessionTool | SkillReadTool): SessionToolResult {
  return name === SKILL_READ_TOOL ? skillReadRefusal("not_available") : notAvailableResult(name);
}

/**
 * Builds the `ocw_session` MCP server: every listed tool with the daemon's description, each a relay to the daemon.
 * Never throws to the client: a transport failure or an answer that is not the relay's is that tool's `not_available`
 * result. Arguments are never logged.
 */
export function createSessionMcpServer(
  config: SessionShimConfig,
  tools: readonly ListedSessionTool[],
  stderr?: Writable,
): McpServer {
  const server = new McpServer(
    { name: WORK_SESSION_MCP_SERVER, version: RUNTIME_VERSION },
    { instructions: SESSION_SERVER_INSTRUCTIONS },
  );
  const note = (words: string) => stderr?.write(`ocw-runtime session-mcp: ${words}\n`);
  for (const { name, description } of tools) {
    const inputSchema = name === SKILL_READ_TOOL ? SkillReadInput : WORK_SESSION_TOOL_TABLE[name].input;
    server.registerTool(
      name,
      { description, inputSchema },
      async (args: unknown, extra: { signal: AbortSignal }) => {
        let answer: { ok: boolean; result?: unknown; error?: string };
        try {
          answer = await sessionControlCall(
            config.socket,
            { cmd: "sessionToolCall", session: config.session, token: config.token, tool: name, args },
            CALL_TIMEOUT_MS,
            extra.signal,
          );
        } catch {
          note("the daemon could not be reached");
          return asMcp(unavailable(name));
        }
        const parsed = answer.ok ? ShimAnswer.safeParse(answer.result) : null;
        if (!parsed?.success) {
          note("the daemon did not answer the call");
          return asMcp(unavailable(name));
        }
        return parsed.data;
      },
    );
  }
  return server;
}

/**
 * The session's tools from the daemon (the session's own token), each a `WorkSessionTool` once; throws in fixed words
 * when the daemon cannot be reached or lists none this shim knows.
 */
export async function fetchSessionTools(config: SessionShimConfig): Promise<ListedSessionTool[]> {
  let answer: { ok: boolean; result?: unknown; error?: string };
  try {
    answer = await sessionControlCall(
      config.socket,
      { cmd: "sessionToolList", session: config.session, token: config.token },
      LIST_TIMEOUT_MS,
      undefined,
    );
  } catch {
    throw new SessionMcpShimError("the daemon could not be reached");
  }
  const list = answer.ok ? ListAnswer.safeParse(answer.result) : null;
  const tools: ListedSessionTool[] = [];
  for (const entry of list?.success ? list.data : []) {
    const known = WorkSessionTool.safeParse(entry.name);
    const name = known.success ? known.data : entry.name === SKILL_READ_TOOL ? SKILL_READ_TOOL : null;
    // A tool a newer daemon lists and this shim does not know is skipped; a repeated one is listed once.
    if (name === null || tools.some((t) => t.name === name)) continue;
    tools.push({ name, description: entry.description });
  }
  if (tools.length === 0) throw new SessionMcpShimError("the daemon did not allow this session's tools");
  return tools;
}

/**
 * `ocw-runtime session-mcp`: reads the env and the token file, asks the daemon for the session's tools (throws before
 * serving when any of them is not valid), then serves MCP on stdin/stdout until Codex closes stdin.
 */
export async function runSessionMcpShim(io: SessionMcpShimIo): Promise<void> {
  const config = await readSessionShimConfig(io.env);
  const tools = await fetchSessionTools(config);
  const server = createSessionMcpServer(config, tools, io.stderr);
  await server.connect(new StdioServerTransport(io.stdin, io.stdout));
}
