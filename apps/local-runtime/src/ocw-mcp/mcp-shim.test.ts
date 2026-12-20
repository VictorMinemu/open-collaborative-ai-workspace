import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { OcwMcpName, OcwMcpScope, workspaceCatalog } from "@ocw/contracts";
import { afterEach, expect, it } from "vitest";
import { ControlRequestSchema, controlSocketPath } from "../control-socket.js";
import { workspaceControlCall } from "./mcp-shim.js";
import { readWorkspaceShim, WorkspaceShimRegistry } from "./shim-token.js";
import { shimFixture } from "./testing-shim.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close();
});
const fixture = () => shimFixture(clean);
it("correlates a live workspace tool list and call under one synthetic handoff", async () => {
  const { home, env, memberId, calls } = await fixture();
  const grant = await readWorkspaceShim(env);
  const path = controlSocketPath(home);
  const list = await workspaceControlCall(path, { ...grant, cmd: "workspaceToolList" }, 3000);
  const answer = await workspaceControlCall(
    path,
    { ...grant, cmd: "workspaceToolCall", call: { name: "whoami", arguments: {} } },
    3000,
  );
  expect(list).toMatchObject({ ok: true, id: expect.any(String), result: OcwMcpScope.options });
  expect(answer).toMatchObject({
    ok: true,
    id: expect.any(String),
    result: { status: "ok", name: "whoami", result: { memberId } },
  });
  expect(list.id).not.toBe(answer.id);
  expect(calls()).toBe(1);
});
it("negotiates with a real stdio child and the private control socket, with exactly the shared eight tools", async () => {
  const { home, env, memberId, calls, next } = await fixture();
  const cli =
    process.env.OCW_TEST_WORKSPACE_BUNDLE ?? join(import.meta.dirname, "..", "..", "bin", "ocw-runtime");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "workspace-mcp"],
    env: { ...env, HOME: home },
    stderr: "pipe",
  });
  const client = new Client({ name: "fixture", version: "1.0.0" });
  clean.push(() => client.close());
  let diagnostic = false;
  transport.stderr?.on("data", () => {
    diagnostic = true;
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(OcwMcpName.options);
  expect(tools).toEqual(workspaceCatalog());
  expect((await client.callTool({ name: "whoami", arguments: {} })).structuredContent).toMatchObject({
    status: "ok",
    name: "whoami",
    result: { memberId },
  });
  next();
  expect((await client.callTool({ name: "whoami", arguments: {} })).isError).toBe(true);
  expect(calls()).toBe(1);
  expect(diagnostic).toBe(false);
}, 30000);
it("binds a locally protected capability to one live child, project, generation and shim family", async () => {
  const { home, env, lease, registry, handle, move } = await fixture();
  expect((await lstat(lease.tokenFile)).mode & 0o777).toBe(0o600);
  const token = (await readFile(lease.tokenFile, "utf8")).trim();
  expect(JSON.stringify(env).includes(token)).toBe(false);
  const { session, project, generation } = lease;
  const request = { cmd: "workspaceToolList" as const, session, project, generation, token };
  expect(await registry.control(request)).toEqual(OcwMcpScope.options);
  expect(ControlRequestSchema.safeParse({ ...request, userId: randomUUID() }).success).toBe(false);
  expect(await registry.control({ ...request, session: randomUUID() })).toEqual([]);
  expect(await registry.control({ ...request, project: "c".repeat(64) })).toEqual([]);
  expect(await registry.control({ ...request, token: "a".repeat(64) })).toEqual([]);
  expect(await registry.control({ ...request, generation: randomUUID() })).toEqual([]);
  await expect(
    readWorkspaceShim({
      ...env,
      OCW_WORKSPACE_TOKEN_FILE: join(home, "run", "sessions", session, "shim-token"),
    }),
  ).rejects.toThrow("unavailable");
  await chmod(lease.tokenFile, 0o644);
  await expect(readWorkspaceShim(env)).rejects.toThrow("unavailable");
  await chmod(lease.tokenFile, 0o600);
  const other = await handle.shim?.();
  if (!other) throw Error("No replacement");
  expect(other.tokenFile === lease.tokenFile).toBe(false);
  expect(await registry.control(request)).toEqual([]);
  const current = { ...request, token: (await readFile(other.tokenFile, "utf8")).trim() };
  expect(await registry.control(current)).toEqual(OcwMcpScope.options);
  move();
  expect(await registry.control(current)).toEqual([]);
});
it("sweeps only owned stale capability files during restart", async () => {
  const { registry, lease, home } = await fixture();
  const unrelated = join(home, "run", "workspace-mcp", lease.session, "keep.txt");
  await writeFile(unrelated, "local");
  const restarted = new WorkspaceShimRegistry(home, () => null);
  await restarted.sweep();
  expect(await lstat(lease.tokenFile).catch(() => null)).toBeNull();
  expect(await readFile(unrelated, "utf8")).toBe("local");
  await registry.stop();
});
