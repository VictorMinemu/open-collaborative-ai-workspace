/**
 * D-02 (07.13.1.1.1): a bot that really goes is removed through OpenClaw's own `agents.delete` (which closes and fences
 * the agent's databases and moves its files to `<home>/.Trash`), never with a raw `rm` of live state. Only the trash
 * containers that one call created are removed afterwards (research Pitfall 12: no transcript lingers).
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentDeleter } from "./agent-delete.js";

type Call = { method: string; opts: unknown; params: unknown; extra: unknown };

let home: string;
let outside: string;
let calls: Call[];
let logs: string[];
const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
const trash = (...p: string[]) => path.join(home, ".Trash", ...p);

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "ocw-home-"));
  outside = mkdtempSync(path.join(tmpdir(), "ocw-outside-"));
  calls = [];
  logs = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** A fake `callGatewayFromCli` that runs `during` (what OpenClaw would do) and answers `answer`. */
function deleterWith(answer: () => unknown, during: () => void = () => {}) {
  return createAgentDeleter({
    homeDir: home,
    log,
    load: async () => ({
      callGatewayFromCli: async (method, opts, params, extra) => {
        calls.push({ method, opts, params, extra });
        during();
        return answer();
      },
    }),
  });
}

describe("createAgentDeleter", () => {
  it("calls agents.delete with deleteFiles over the gateway's own client and logs the id", async () => {
    const d = deleterWith(() => ({ ok: true, agentId: "ocw-a1", removedBindings: 0, removed: [] }));
    expect(await d.delete("ocw-a1")).toBe(true);
    expect(calls).toEqual([
      {
        method: "agents.delete",
        opts: { json: true, timeout: "30000" },
        params: { agentId: "ocw-a1", deleteFiles: true },
        extra: { progress: false },
      },
    ]);
    expect(logs).toEqual(["deleted OpenClaw agent ocw-a1 (agents.delete)"]);
  });

  it("refuses foreign, traversal and odd ids without calling OpenClaw", async () => {
    const d = deleterWith(() => ({ ok: true }));
    for (const id of [
      "main",
      "work",
      "ocw-",
      "ocw-../../etc",
      "ocw-a/b",
      "../ocw-a",
      "OCW-A",
      "ocw-a b",
      "",
    ]) {
      expect(await d.delete(id)).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("removes only the trash containers that call created; never follows a link; leaves other entries", async () => {
    mkdirSync(trash(".fs-safe-trash-1-a", "agent"), { recursive: true });
    writeFileSync(trash(".fs-safe-trash-1-a", "agent", "keep.txt"), "older");
    writeFileSync(path.join(outside, "target.txt"), "never followed");
    const d = deleterWith(
      () => ({
        ok: true,
        agentId: "ocw-a1",
        removed: [{ path: "/state/agents/ocw-a1/agent", method: "trash" }],
      }),
      () => {
        mkdirSync(trash(".fs-safe-trash-2-b", "agent"), { recursive: true });
        writeFileSync(trash(".fs-safe-trash-2-b", "agent", "openclaw-agent.sqlite"), "zebra-secret-41");
        symlinkSync(outside, trash(".fs-safe-trash-3-c"));
        mkdirSync(trash("not-ours"), { recursive: true });
      },
    );
    expect(await d.delete("ocw-a1")).toBe(true);
    expect(existsSync(trash(".fs-safe-trash-1-a", "agent", "keep.txt"))).toBe(true);
    expect(existsSync(trash(".fs-safe-trash-2-b"))).toBe(false);
    expect(() => lstatSync(trash(".fs-safe-trash-3-c"))).toThrow();
    expect(existsSync(path.join(outside, "target.txt"))).toBe(true);
    expect(existsSync(trash("not-ours"))).toBe(true);
    // Never a path outside the trash container names.
    expect(logs.join("\n")).not.toContain(home);
  });

  it("a missing trash directory is no container (and OpenClaw creating it is fine)", async () => {
    const d = deleterWith(
      () => ({ ok: true, removed: [{ path: "/x", method: "trash" }] }),
      () => mkdirSync(trash(".fs-safe-trash-9-z"), { recursive: true }),
    );
    expect(await d.delete("ocw-a1")).toBe(true);
    expect(existsSync(trash(".fs-safe-trash-9-z"))).toBe(false);
  });

  it("an answer with nothing trashed, or a failed call, removes nothing", async () => {
    const created = () => mkdirSync(trash(".fs-safe-trash-4-d"), { recursive: true });
    const none = deleterWith(() => ({ ok: true, removed: [] }), created);
    expect(await none.delete("ocw-a1")).toBe(true);
    expect(existsSync(trash(".fs-safe-trash-4-d"))).toBe(true);
    rmSync(trash(".fs-safe-trash-4-d"), { recursive: true });

    const failing = deleterWith(() => {
      throw new Error(`Agent "ocw-a1" is the only configured agent and cannot be deleted.${"x".repeat(300)}`);
    }, created);
    expect(await failing.delete("ocw-a1")).toBe(false);
    expect(existsSync(trash(".fs-safe-trash-4-d"))).toBe(true);
    const warning = logs.at(-1) ?? "";
    expect(warning).toContain("ocw-a1");
    expect(warning).toContain("is the only configured agent");
    expect(warning.length).toBeLessThan(260);

    const notOk = deleterWith(() => ({ ok: false }));
    expect(await notOk.delete("ocw-a1")).toBe(false);
  });

  it("a gateway runtime that cannot be loaded is a failed delete, never a throw", async () => {
    const d = createAgentDeleter({
      homeDir: home,
      log,
      load: async () => {
        throw new Error("Cannot find module 'openclaw/plugin-sdk/gateway-runtime'");
      },
    });
    expect(await d.delete("ocw-a1")).toBe(false);
    expect(logs.at(-1)).toContain("ocw-a1");
  });
});
