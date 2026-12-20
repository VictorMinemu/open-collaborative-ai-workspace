import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { registerFull } from "./register-full.js";
import { createToolGuard } from "./tool-guard.js";
import { withTurnScopedTools } from "./turn-scoped-tools.js";

const name = "ocw_delegate_bot";
it("keeps exactly one scoped factory, without adding the tool to unconfigured bots", () => {
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const registered: string[] = [];
  registerFull(
    {
      on: () => {},
      registerTool: (_f: unknown, opts: { name: string }) => registered.push(opts.name),
    } as never,
    createToolGuard({ client: () => null }),
  );
  for (const tools of [
    registered,
    manifest.contracts.tools as string[],
    withTurnScopedTools(["ocw_agent_card", name]),
  ]) {
    expect(tools.filter((t) => t === name)).toEqual([name]);
  }
  expect(withTurnScopedTools([])).not.toContain(name);
  expect(withTurnScopedTools(["ocw_agent_card"])).toContain(name);
});
it("keeps the self-validated effect behind the active offer, local taint, and normal call cap", async () => {
  const guard = createToolGuard({ client: () => null });
  const ctx = { sessionKey: "agent:ocw-a1:ocw:direct:c1", agentId: "ocw-a1", runId: "active" };
  const gate = (toolName: string) =>
    guard.beforeToolCall({ toolName, params: {}, toolCallId: toolName }, ctx);
  for (const [shown, tainted] of [
    [false, false],
    [true, true],
    [true, false],
  ] as const) {
    guard.beginTurn(ctx.sessionKey, {
      agentId: "a1",
      eventId: "e1",
      tainted,
      turn: {
        privateBotChat: true,
        delegationVersion: 1,
        tools: shown ? [name] : [],
        toolFlags: { [name]: { sideEffecting: true, untrustedOutput: false } },
        maxToolCalls: 1,
        maxWebCalls: 1,
        memory: [],
        now: null,
      },
    });
    expect(await gate("exec")).toMatchObject({ block: true });
    expect(await gate("ocw_delegate_bots")).toMatchObject({ block: true });
    if (!shown || tainted) expect(await gate(name)).toMatchObject({ block: true });
    else {
      expect(await gate(name)).toBeUndefined();
      expect(await gate(name)).toMatchObject({ block: true });
    }
  }
});
