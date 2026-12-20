// Codex detection: `codex --version` + `codex login status`. Only the ChatGPT (subscription)
// login counts as logged in, unless API-key use is explicitly enabled.

import type { RuntimeInfo } from "@ocw/contracts";
import { defaultExec, type ExecFn } from "../claude/detect.js";
import { findExecutable } from "../exec-path.js";
import { CodexSandboxProbe } from "./sandbox-probe.js";

export function parseCodexVersion(stdout: string): string | null {
  return /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(stdout)?.[1] ?? null;
}

/** 'chatgpt' | 'apikey' | null (not logged in / unknown). */
export function parseCodexLogin(output: string): "chatgpt" | "apikey" | null {
  if (/not logged in/i.test(output)) return null;
  if (/logged in/i.test(output) && /chatgpt/i.test(output)) return "chatgpt";
  if (/logged in/i.test(output) && /api key/i.test(output)) return "apikey";
  return null;
}

export async function detectCodex(
  opts: { codexPath?: string; exec?: ExecFn; useApiKey?: boolean; sandbox?: CodexSandboxProbe } = {},
): Promise<RuntimeInfo> {
  const exec = opts.exec ?? defaultExec;
  const bin = opts.codexPath ?? (opts.exec ? "codex" : (findExecutable("codex") ?? "codex"));
  // A bare injected version/login peer is used only for parsing fixtures.
  const sandbox = opts.sandbox ?? (!opts.exec ? new CodexSandboxProbe() : undefined);
  const qualify = sandbox?.begin(bin);
  const info: RuntimeInfo = { id: "codex", installed: false, version: null, loggedIn: false };
  const version = await exec(bin, ["--version"], 10_000).catch(() => null);
  if (version?.code !== 0) {
    await qualify?.(false);
    return info;
  }
  info.installed = true;
  info.version = parseCodexVersion(version.stdout);
  // `codex login status` prints to stderr on some versions.
  const status = await exec(bin, ["login", "status"], 15_000).catch(() => null);
  if (status && status.code === 0) {
    const mode = parseCodexLogin(`${status.stdout}\n${status.stderr}`);
    info.loggedIn = mode === "chatgpt" || (mode === "apikey" && opts.useApiKey === true);
  }
  if (qualify && !(await qualify(true))) info.unavailable = "sandbox_unavailable";
  return info;
}
