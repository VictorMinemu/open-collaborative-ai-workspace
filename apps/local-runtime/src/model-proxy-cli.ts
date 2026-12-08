// 07.18.1 review clients WR-06: the CLI versions the model proxy path was verified on. Below them a CLI may silently
// ignore a switch the path depends on: Claude Code's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` (without it the proxy
// credential reaches every Bash command, hook and stdio MCP server directly) and gateway mode, Codex's provider keys
// (`supports_websockets=false`, `requires_openai_auth=false`), the request's `modelProvider` and the `-c` precedence
// the provider pin relies on (07.18.1-RESEARCH.md: Claude Code 2.1.331 pin era, probed on 2.1.331-2.1.337; Codex
// source read at rust-v0.172.0).
//
// Each real adapter declares its minimum (`RuntimeCapabilities.modelProxyMinCli`). A device announces
// `hello.modelProxy` only when every installed CLI meets its adapter's minimum, so the server keeps the 07.18 path for
// the whole device until the old CLI updates (setup-token to the device for Claude, device slots for Codex): the hello
// is per device, and the server has no per-runtime switch. A proxy account that still reaches an older CLI (one
// installed after the hello) is refused before the adapter sees it.

import { compareRuntimeVersions, RUNTIME_UPDATE_TARGET_LABEL, type RuntimeId } from "@ocw/contracts";

/** The oldest CLI version of each runtime the model proxy path runs on. */
export const MODEL_PROXY_MIN_CLI: Readonly<Record<RuntimeId, string>> = {
  "claude-code": "2.1.331",
  codex: "0.172.0",
};

/**
 * Whether a CLI at `version` may run a proxy account given its adapter's minimum (`undefined` = none). An unknown
 * version never meets a minimum (fail closed).
 */
export function meetsModelProxyMinimum(version: string | null, min: string | undefined): boolean {
  if (min === undefined) return true;
  return version !== null && compareRuntimeVersions(version, min) >= 0;
}

/** The refusal of a proxy account for a CLI older than the minimum. */
export function modelProxyCliTooOldMessage(runtime: RuntimeId): string {
  return `Update ${RUNTIME_UPDATE_TARGET_LABEL[runtime]} on this device to ${MODEL_PROXY_MIN_CLI[runtime]} or later to use the account pool.`;
}
