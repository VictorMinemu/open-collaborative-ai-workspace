import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "vitest";
import { folderAdapterFixture } from "../local-folders/adapter-fixture.js";
import { ClaudeCodeRuntime } from "./claude-runtime.js";

it("pins the real Claude launch configuration and keeps project hooks, instructions, external tools and inherited credentials out", async () => {
  const { options, expire } = await folderAdapterFixture("claude-code");
  const launches: Options[] = [];
  const runtime = new ClaudeCodeRuntime({
    claudePath: "/usr/bin/adapter",
    allowFullAccess: () => true,
    queryFn: ({ options: o }) => {
      launches.push(o);
      throw new Error("launch captured");
    },
  });
  await expect(runtime.start(options, () => {})).rejects.toThrow("launch captured");
  const launch = launches[0]!;
  expect(launch).toMatchObject({
    cwd: options.cwd,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: "default",
    allowDangerouslySkipPermissions: false,
    settings: { permissions: { disableBypassPermissionsMode: "disable" } },
  });
  expect(launch.hooks?.PreToolUse).toHaveLength(1);
  expect(launch.tools).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "Skill"]);
  expect(launch.env?.HOME).toBe("/home/worker");
  expect(launch.env?.ANTHROPIC_AUTH_TOKEN).toBe("ocw-internal");
  expect(launch.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(JSON.stringify(launch)).not.toContain("unreviewed");
  for (const bad of [
    { account: null },
    { permissionMode: "fullAccess" as const },
    { resumeRuntimeSessionId: "prior" },
    { model: "other" },
  ]) {
    await expect(runtime.start({ ...options, ...bad }, () => {})).rejects.toThrow();
  }
  expire();
  await expect(runtime.start(options, () => {})).rejects.toThrow();
  expect(launches).toHaveLength(1);
  await expect(
    runtime.start({ ...options, folderIsolation: undefined, account: null }, () => {}),
  ).rejects.toThrow("launch captured");
  expect(launches[1]?.settingSources).toEqual(["project"]);
});
