// 07.18.1 (D-04, D-06, ADR-0057): the environment a Claude Code process gets when its session runs through the API's
// model proxy. The account's own credential never reaches the device: the CLI runs in its gateway mode
// (`ANTHROPIC_BASE_URL` = `<server>/api/v1/model-proxy/anthropic`, `ANTHROPIC_AUTH_TOKEN` = a per-session proxy
// credential), and the proxy attaches the pool account's credential server-side.
//
// `ANTHROPIC_AUTH_TOKEN` sits above `ANTHROPIC_API_KEY`, `apiKeyHelper` and `CLAUDE_CODE_OAUTH_TOKEN` in Claude Code's
// credential order (see `pool-env.ts`), so every variable 07.18 strips for a pool token goes here too, and the inherited
// `CLAUDE_CODE_OAUTH_TOKEN` with them. Besides the credential, the child env turns on:
// - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`: Bash commands, hooks and stdio MCP servers start without credentials in their
//   own environment (Pitfall 3). That narrows the exposure; it does not close it. The variable stays in the
//   environment Claude Code itself was started with, and any process of the same OS user can read another one's
//   environment (`/proc/<pid>/environ` on Linux, `ps eww` on macOS). So code a turn runs (a repository's tests or
//   scripts, a prompt injection) can read the session's proxy credential and use the pool while that session is live.
//   Accepted residual risk, bounded server-side (ADR-0057, "Residual risk"). Review clients CR-01 checked the pinned
//   CLI (2.1.337 binary) for a way to keep the credential out of its environment: the `*_FILE_DESCRIPTOR` variables
//   are undocumented internals (the gateway descriptor serves only `CLAUDE_CODE_USE_GATEWAY`, reads only a socket and
//   is ignored when the CLI has an IPC channel), and an `apiKeyHelper` command can be run by that same code, so
//   neither is used.
// - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`: no telemetry, version checks or release notes beside the proxy.
// - `CLAUDE_CODE_DISABLE_FAST_MODE`: subscription fast mode spends usage credits, never on an org pool account.
//
// A-06 reuse (probed 2026-11-24, see `pool-env.ts`): the flag settings layer beats a project's `.claude/settings.json`,
// so `proxyFlagEnv` pins the proxy base URL, the empty API-key/provider/socket variables, the daemon's own network
// variables and the three switches above, and a repository cannot send the credential elsewhere or turn the scrub off.
// The credential itself is never put in the flag settings: they reach the CLI through `--settings`, and a credential
// must never risk appearing in a process argument (visible to every local user in the process list). It lives only in this process's memory for the session and in
// the SDK's `Options.env`, which replaces the child's env. Never logged, written, put in an event, an error or a frame.

import {
  CLAUDE_POOL_PINNED_EMPTY_VARS,
  CLAUDE_POOL_PINNED_NETWORK_VARS,
  CLAUDE_POOL_STRIPPED_VARS,
} from "./pool-env.js";

/** Switches every proxied Claude Code child runs with (also pinned in the flag settings). */
export const CLAUDE_PROXY_CHILD_VARS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FAST_MODE: "1",
};

/**
 * 07.18.1 (discretion item): a catalog probe through the proxy asks it for the account's models
 * (`GET <base>/v1/models`) instead of the CLI's built-in list. Only for the catalog credential.
 */
export const CLAUDE_PROXY_MODEL_DISCOVERY_VARS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
};

/** `base` (the daemon's usual child env) without the competing credentials, plus the proxy credential and switches. */
export function proxyChildEnv(
  base: Record<string, string | undefined>,
  token: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) if (!CLAUDE_POOL_STRIPPED_VARS.includes(k)) env[k] = v;
  env.ANTHROPIC_AUTH_TOKEN = token;
  Object.assign(env, CLAUDE_PROXY_CHILD_VARS);
  return env;
}

/**
 * The `env` of the flag settings layer for a proxied session (A-06: it beats project settings): the base URL is the
 * proxy's, the API-key, provider, gateway, credential-descriptor and socket variables are empty, the proxy and CA
 * variables are the daemon's own ("" when unset) and the scrub, traffic and fast-mode switches are on.
 * `ANTHROPIC_AUTH_TOKEN` is absent on purpose: pinned empty it would replace the child's credential, set it would put
 * the credential in a process argument.
 */
export function proxyFlagEnv(
  daemonEnv: Record<string, string | undefined>,
  baseUrl: string,
): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_BASE_URL: baseUrl };
  for (const k of CLAUDE_POOL_PINNED_EMPTY_VARS) if (k !== "ANTHROPIC_AUTH_TOKEN") env[k] = "";
  for (const k of CLAUDE_POOL_PINNED_NETWORK_VARS) env[k] = daemonEnv[k] ?? "";
  Object.assign(env, CLAUDE_PROXY_CHILD_VARS);
  return env;
}
