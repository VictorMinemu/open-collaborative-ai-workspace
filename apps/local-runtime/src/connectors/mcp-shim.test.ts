import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CONNECTOR_BRIDGE_LIMITS, CONNECTOR_BRIDGE_SERVER } from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ControlRequestSchema, controlSocketPath, ToolFrame } from "../control-socket.js";
import { ConnectorShimRegistry, readConnectorShim, readWorkspaceShim } from "../ocw-mcp/shim-token.js";
import { connectorControlCall, connectorsMcpShim } from "./mcp-shim.js";
import {
  ANA,
  BEN,
  bridgeGrant,
  bridgeTools,
  connectorShimFixture,
  READ_TOOL,
  WRITE_TOOL,
} from "./testing-shim.js";
import { CONNECTOR_SERVER_INSTRUCTIONS, CONNECTOR_STATUS_TEXT } from "./tools.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close();
});
const CLI = join(import.meta.dirname, "..", "..", "bin", "ocw-runtime");
const OK = { status: "ok", content: "Synthetic answer", truncated: false, isError: false };

/** The request a shim holding `env` sends. */
async function requests(env: Record<string, string>) {
  const auth = await readConnectorShim(env);
  return {
    list: { ...auth, cmd: "connectorToolList" as const },
    call: { ...auth, cmd: "connectorToolCall" as const, name: READ_TOOL, arguments: {} },
  };
}
const listed = (tools: unknown) => (tools as Array<{ name: string }>).map((t) => t.name);

describe("the capability", () => {
  it("is one private file for the session, the project and the tool set, and never names its token", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const { shim, env } = await f.issue();
    const stat = await lstat(shim.tokenFile);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.nlink).toBe(1);
    const token = (await readFile(shim.tokenFile, "utf8")).trim();
    expect(JSON.stringify(env)).not.toContain(token);
    const { list, call } = await requests(env);
    expect(listed(await f.registry.control(list))).toEqual([READ_TOOL, WRITE_TOOL]);
    expect(await f.registry.control(call)).toEqual(OK);
    expect(f.frames).toHaveLength(1);
    for (const wrong of [
      { token: "c".repeat(64) },
      { session: randomUUID() },
      { project: "c".repeat(64) },
      { digest: BEN },
    ]) {
      expect(await f.registry.control({ ...list, ...wrong })).toEqual([]);
      expect(await f.registry.control({ ...call, ...wrong })).toEqual({ status: "unavailable" });
    }
    f.move();
    expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
    expect(f.frames).toHaveLength(1);
  });

  it("is withdrawn before the next one is issued", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const first = await f.issue();
    const old = await requests(first.env);
    const second = await f.issue();
    expect(await lstat(first.shim.tokenFile).catch(() => null)).toBeNull();
    expect(first.shim.usable()).toBe(false);
    expect(await f.registry.control(old.call)).toEqual({ status: "unavailable" });
    expect(await f.registry.control((await requests(second.env)).call)).toEqual(OK);
  });

  it("is not issued without a grant", async () => {
    const f = await connectorShimFixture(clean);
    expect(await f.handle.shim?.()).toBeNull();
  });

  it("serves the next prompts of the same author, each under its own grant, and nothing between them", async () => {
    const f = await connectorShimFixture(clean);
    const one = f.prompt();
    const { shim, env } = await f.issue();
    const { list, call } = await requests(env);
    expect(await f.registry.control(call)).toEqual(OK);
    one.end();
    expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
    expect(shim.usable()).toBe(true);
    const two = f.prompt();
    expect(two.grant?.generation).not.toBe(one.grant?.generation);
    expect(listed(await f.registry.control(list))).toEqual([READ_TOOL, WRITE_TOOL]);
    expect(await f.registry.control(call)).toEqual(OK);
    expect(f.frames.map((x) => x.generation)).toEqual([one.grant?.generation, two.grant?.generation]);
    expect(await lstat(shim.tokenFile)).toBeTruthy();
  });

  it("never serves another author's grant, even for the very same tools, nor its own author's return", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt().end();
    const start = f.prompt();
    const { shim, env } = await f.issue();
    const { list, call } = await requests(env);
    start.end();
    f.prompt(bridgeGrant(BEN));
    // At once: the file goes away a moment later.
    expect(shim.usable()).toBe(false);
    expect(await f.registry.control(list)).toEqual([]);
    expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
    f.prompt(bridgeGrant(ANA));
    expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
    expect(f.frames).toHaveLength(0);
    await shim.close();
    expect(await lstat(shim.tokenFile).catch(() => null)).toBeNull();
  });

  it.each(["another author's steer", "a revoke", "a lost link"])(
    "is withdrawn when %s ends the grant of a running prompt",
    async (how) => {
      const f = await connectorShimFixture(clean);
      const turn = f.prompt();
      const { shim, env } = await f.issue();
      const { call } = await requests(env);
      if (how === "a revoke")
        f.relay.onServerFrame({
          type: "connector.revoke",
          sessionId: f.session,
          generation: turn.grant?.generation ?? "",
        });
      else if (how === "a lost link") f.relay.disconnect();
      else f.relay.onPrompt(f.session, randomUUID(), bridgeGrant(BEN), { steer: true });
      expect(shim.usable()).toBe(false);
      turn.end();
      // What this turn left running must not work under the author's next prompt.
      f.prompt(bridgeGrant(ANA));
      expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
      expect(f.frames).toHaveLength(0);
    },
  );

  it.each(["a prompt without a grant", "a prompt with an unreadable grant", "a steer that finds no turn"])(
    "does not survive %s between two prompts of its author",
    async (between) => {
      const f = await connectorShimFixture(clean);
      const first = f.prompt();
      const { shim, env } = await f.issue();
      const { list, call } = await requests(env);
      first.end();
      const other = randomUUID();
      if (between === "a prompt with an unreadable grant")
        f.relay.onPrompt(f.session, other, { ...bridgeGrant(BEN), url: "https://x.test" } as never);
      else f.relay.onPrompt(f.session, other, undefined, { steer: between.startsWith("a steer") });
      f.relay.onTurnStarted(f.session, other);
      const refused = async () => {
        expect(await f.registry.control(list)).toEqual([]);
        expect(await f.registry.control(call)).toEqual({ status: "unavailable" });
      };
      expect(shim.usable()).toBe(false);
      await refused();
      f.relay.onTurnEnded(f.session, other);
      f.prompt(bridgeGrant(ANA));
      expect(shim.usable()).toBe(false);
      await refused();
      expect(f.frames).toHaveLength(0);
      await shim.close();
      expect(await lstat(shim.tokenFile).catch(() => null)).toBeNull();
    },
  );

  it("keeps serving the turn that the author's own steer joins", async () => {
    const f = await connectorShimFixture(clean);
    const turn = f.prompt();
    const { shim, env } = await f.issue();
    f.relay.onPrompt(f.session, randomUUID(), turn.grant ?? undefined, { steer: true });
    expect(shim.usable()).toBe(true);
    expect(await f.registry.control((await requests(env)).call)).toEqual(OK);
  });

  it("knows that a list found no live grant: that process has no tools to offer", async () => {
    const f = await connectorShimFixture(clean);
    const turn = f.prompt();
    const { shim, env } = await f.issue();
    const { list } = await requests(env);
    expect(await f.registry.control({ ...list, token: "c".repeat(64) })).toEqual([]);
    expect(shim.usable()).toBe(true);
    turn.end();
    expect(await f.registry.control(list)).toEqual([]);
    expect(shim.usable()).toBe(false);
  });

  it("answers unknown for a change whose capability is withdrawn while it waits", async () => {
    const f = await connectorShimFixture(clean, () => null);
    f.prompt();
    const { shim, env } = await f.issue();
    const { call } = await requests(env);
    const read = f.registry.control(call);
    const write = f.registry.control({ ...call, name: WRITE_TOOL });
    await shim.close();
    expect(await read).toEqual({ status: "unavailable" });
    expect(await write).toEqual({ status: "unknown" });
  });

  it("is refused when its file is not the private one the daemon wrote", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const { shim, env } = await f.issue();
    const refused = (changed: Record<string, string> = {}) =>
      expect(readConnectorShim({ ...env, ...changed })).rejects.toThrow("Connector tools unavailable.");
    await refused({ OCW_CONNECTORS_TOKEN_FILE: join(f.home, "run", "other", f.session, "x.cap") });
    await refused({ OCW_CONNECTORS_DIGEST: "short" });
    await chmod(shim.tokenFile, 0o644);
    await refused();
    await chmod(shim.tokenFile, 0o600);
    await link(shim.tokenFile, join(f.home, "second"));
    await refused();
    await rm(join(f.home, "second"));
    await expect(readConnectorShim(env)).resolves.toMatchObject({ session: f.session, digest: ANA });
    // Neither family reads the other's capability.
    await expect(readWorkspaceShim(env)).rejects.toThrow("unavailable");
  });

  it("is swept when the daemon starts again, with nothing else in the folder", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const { shim } = await f.issue();
    const other = join(f.home, "run", "connectors-mcp", f.session, "keep.txt");
    await writeFile(other, "local");
    await new ConnectorShimRegistry(f.home, () => null).sweep();
    expect(await lstat(shim.tokenFile).catch(() => null)).toBeNull();
    expect(await readFile(other, "utf8")).toBe("local");
  });
});

describe("the control requests", () => {
  it("belong to the connectors family alone and take no extra field", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const { env } = await f.issue();
    const { list, call } = await requests(env);
    const frame = (role: string, request: object) =>
      ToolFrame.safeParse({
        type: "tool",
        version: 1,
        id: randomUUID(),
        role,
        deadline: Date.now() + 1000,
        request,
      }).success;
    for (const request of [list, call]) {
      expect(ControlRequestSchema.safeParse(request).success).toBe(true);
      expect(frame("connectors", request)).toBe(true);
      expect(frame("workspace", request)).toBe(false);
      expect(ControlRequestSchema.safeParse({ ...request, generation: randomUUID() }).success).toBe(false);
    }
    expect(ControlRequestSchema.safeParse({ ...call, name: "a.b" }).success).toBe(false);
    const large = { text: "x".repeat(CONNECTOR_BRIDGE_LIMITS.argumentsBytes) };
    expect(ControlRequestSchema.safeParse({ ...call, arguments: large }).success).toBe(false);
    const path = controlSocketPath(f.home);
    expect(await connectorControlCall(path, list, 3000)).toMatchObject({ ok: true, result: bridgeTools });
    expect(await connectorControlCall(path, call, 3000)).toMatchObject({ ok: true, result: OK });
  });
});

describe("ocw-runtime connectors-mcp", () => {
  it("serves a real stdio child exactly the granted tools and hands over calls, across prompts", async () => {
    const f = await connectorShimFixture(clean);
    const one = f.prompt();
    const { env } = await f.issue();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "connectors-mcp"],
      env: { ...env, HOME: f.home },
      stderr: "pipe",
    });
    const client = new Client({ name: "fixture", version: "1.0.0" });
    clean.push(() => client.close());
    let diagnostic = "";
    transport.stderr?.on("data", (d) => {
      diagnostic += String(d);
    });
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe(CONNECTOR_BRIDGE_SERVER);
    expect(client.getInstructions()).toBe(CONNECTOR_SERVER_INSTRUCTIONS);
    const { tools } = await client.listTools();
    expect(tools).toEqual(
      bridgeTools.map(({ readOnly, ...tool }) => ({ ...tool, annotations: { readOnlyHint: readOnly } })),
    );
    const args = { $id: "private-argument" };
    const text = async (name: string, more: Record<string, unknown> = {}) => {
      const { content, isError } = await client.callTool({ name, arguments: more });
      return { text: (content as Array<{ text: string }>).map((c) => c.text).join(), isError: !!isError };
    };
    expect(await text(READ_TOOL, args)).toEqual({ text: "Synthetic answer", isError: false });
    expect(f.frames[0]).toMatchObject({ name: READ_TOOL, arguments: args });
    one.end();
    expect(await text(WRITE_TOOL)).toEqual({ text: CONNECTOR_STATUS_TEXT.unavailable, isError: true });
    f.prompt();
    expect(await text(WRITE_TOOL)).toEqual({ text: "Synthetic answer", isError: false });
    // A refusal on this side sends nothing.
    const sent = f.frames.length;
    const large = { text: "x".repeat(CONNECTOR_BRIDGE_LIMITS.argumentsBytes) };
    expect(await text(WRITE_TOOL, large)).toEqual({ text: CONNECTOR_STATUS_TEXT.invalid, isError: true });
    expect(await text("no.such")).toEqual({ text: CONNECTOR_STATUS_TEXT.invalid, isError: true });
    f.prompt(bridgeGrant(BEN));
    expect(await text(READ_TOOL)).toEqual({ text: CONNECTOR_STATUS_TEXT.unavailable, isError: true });
    expect((await client.listTools()).tools).toEqual([]);
    expect(f.frames).toHaveLength(sent);
    expect(diagnostic).toBe("");
  }, 30_000);

  it("says that a change may have run when the daemon gives no answer, and that a read did not", async () => {
    const f = await connectorShimFixture(clean);
    f.prompt();
    const { env } = await f.issue();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const answers = new Map<number, (m: { result: { content: Array<{ text: string }> } }) => void>();
    let rest = "";
    stdout.setEncoding("utf8").on("data", (d: string) => {
      rest += d;
      for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
        const message = JSON.parse(rest.slice(0, i));
        rest = rest.slice(i + 1);
        answers.get(message.id)?.(message);
      }
    });
    let id = 0;
    const send = (method: string, params: object) =>
      new Promise<{ result: { content: Array<{ text: string }> } }>((resolve) => {
        answers.set(++id, resolve);
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    await connectorsMcpShim({ env, stdin, stdout });
    await send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    await send("tools/list", {});
    for (const close of clean.splice(1).reverse()) await close();
    const call = async (name: string) =>
      (await send("tools/call", { name, arguments: {} })).result.content[0]?.text;
    expect(await call(READ_TOOL)).toBe(CONNECTOR_STATUS_TEXT.unavailable);
    expect(await call(WRITE_TOOL)).toBe(CONNECTOR_STATUS_TEXT.unknown);
    // Not listed here, so nobody knows that it only reads.
    expect(await call("crm__other")).toBe(CONNECTOR_STATUS_TEXT.unknown);
  });

  it.each([
    ["an extra argument", ["private-argument"]],
    ["no capability", []],
  ])(
    "with %s ends with a fixed line and exit code 2",
    async (_, extra) => {
      const child = spawn(process.execPath, [CLI, "connectors-mcp", ...extra], {
        env: { PATH: process.env.PATH, OCW_CONNECTORS_TOKEN_FILE: "/private/other.cap" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      const code = await new Promise((resolve) => child.once("close", resolve));
      expect({ code, stdout, stderr }).toEqual({
        code: 2,
        stdout: "",
        stderr: "Connector tools unavailable.\n",
      });
    },
    30_000,
  );
});
