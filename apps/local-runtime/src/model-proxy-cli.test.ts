import { describe, expect, it } from "vitest";
import { ClaudeCodeRuntime } from "./claude/claude-runtime.js";
import { CodexRuntime } from "./codex/codex-runtime.js";
import { FakeRuntime } from "./fake/fake-runtime.js";
import {
  MODEL_PROXY_MIN_CLI,
  meetsModelProxyMinimum,
  modelProxyCliTooOldMessage,
} from "./model-proxy-cli.js";

describe("the CLI versions the model proxy needs (07.18.1 review clients WR-06)", () => {
  it("are the versions the phase research verified, declared by the two real adapters only", () => {
    expect(MODEL_PROXY_MIN_CLI).toEqual({ "claude-code": "2.1.331", codex: "0.172.0" });
    expect(new ClaudeCodeRuntime().capabilities.modelProxyMinCli).toBe("2.1.331");
    expect(new CodexRuntime().capabilities.modelProxyMinCli).toBe("0.172.0");
    expect(new FakeRuntime("claude-code").capabilities.modelProxyMinCli).toBeUndefined();
  });

  it.each([
    ["2.1.331", "2.1.331", true],
    ["2.1.337", "2.1.331", true],
    ["2.2.0", "2.1.331", true],
    ["2.1.330", "2.1.331", false],
    ["2.1.287", "2.1.331", false],
    ["0.172.0", "0.172.0", true],
    ["0.174.0", "0.172.0", true],
    ["0.172.0-alpha.3", "0.172.0", false],
    ["0.160.0", "0.172.0", false],
    [null, "0.172.0", false],
    ["fake", undefined, true],
    [null, undefined, true],
  ] as const)("%s against %s → %s", (version, min, ok) => {
    expect(meetsModelProxyMinimum(version, min)).toBe(ok);
  });

  it("names the CLI and the version to update to", () => {
    expect(modelProxyCliTooOldMessage("codex")).toBe(
      "Update Codex on this device to 0.172.0 or later to use the account pool.",
    );
    expect(modelProxyCliTooOldMessage("claude-code")).toBe(
      "Update Claude Code on this device to 2.1.331 or later to use the account pool.",
    );
  });
});
