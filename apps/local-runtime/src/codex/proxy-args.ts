// 07.18.1 (D-04, D-07, ADR-0057): how a Codex session runs through the API's model proxy. The arguments are OpenAI's
// documented Sign in with ChatGPT configuration for `codex app-server`
// (developers.openai.com/siwc/token-sharing-open-source/codex-app-server) with only `base_url` changed to the proxy's
// (`<server>/api/v1/model-proxy/openai/v1`): a custom provider on the Responses wire API that reads its bearer from
// `env_key`, so Codex needs no ChatGPT login and no `CODEX_HOME` slot (`requires_openai_auth=false`), and that never
// uses websockets for Responses (SSE only). Every setting is a per-process `-c` override: the user's
// `~/.codex/config.toml` is never written, and the overrides beat what that file or a repository says.
//
// The credential (a per-session proxy credential, never an account credential) is only in the child's environment,
// under a variable that survives `codexChildEnv` (which drops every `OCW_*` variable and `OPENAI_API_KEY` /
// `CODEX_API_KEY`). Codex 0.172 gives shell commands its whole environment (`shell_environment_policy.
// ignore_default_excludes` defaults to true, so the `*TOKEN*` default exclude does not apply): the variable is set to
// "" for shell commands, so it is not in a shell command's own environment (Pitfall 3). Review clients WR-02: through
// `shell_environment_policy.set.<VAR>`, a dotted key that merges into the user's `set` table and applies after every
// exclude (codex-rs `protocol/src/shell_environment.rs` populate_env @ rust-v0.172.0). A `-c` `exclude` array would
// replace the user's own `exclude` list and displace their `filters` (`config/src/merge.rs`), so secrets they keep out
// of shell commands would reach them in proxied sessions only. That narrows the exposure; it does not
// close it: the variable stays in the app-server's own environment, which any process of the same OS user can read
// (`/proc/<pid>/environ`, `ps eww`), so code a turn runs can read the session's proxy credential while the session is
// live. Codex reads a provider's bearer only from `env_key` or a command (`auth`), which that code could run too.
// Accepted residual risk, bounded server-side (ADR-0057, "Residual risk"). Never in a process argument, a log line or
// a file.

import { RuntimeError } from "../runtime.js";
import { CODEX_APP_SERVER_ARGS, codexChildEnv } from "./codex-runtime.js";

/** The custom model provider id every proxied app-server runs on. */
export const CODEX_PROXY_PROVIDER_ID = "ocw_pool";

/** The child variable Codex reads the proxy credential from (`env_key`). */
export const CODEX_PROXY_TOKEN_VAR = "CODEX_OCW_PROXY_TOKEN";

// Quotes, backslashes and control characters (C0, DEL, C1) never reach a TOML value built here.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this refuses.
const UNSAFE_TOML_CHARS = /["\\\u0000-\u001f\u007f-\u009f]/;

/** The `codex app-server` arguments of a proxied session, catalog or title: today's plus the provider overrides. */
export function codexProxyArgs(baseUrl: string, folder = false): string[] {
  if (UNSAFE_TOML_CHARS.test(baseUrl)) {
    throw new RuntimeError("the model proxy URL cannot be passed to Codex", "runtime_unavailable");
  }
  const p = `model_providers.${CODEX_PROXY_PROVIDER_ID}`;
  const overrides = [
    ...(folder
      ? [
          "project_doc_max_bytes=0",
          'web_search="disabled"',
          "features.shell_tool=false",
          "features.shell_snapshot=false",
          "features.multi_agent=false",
          "features.apps=false",
          "features.plugins=false",
          "mcp_servers={}",
          'shell_environment_policy.inherit="none"',
        ]
      : []),
    `model_provider="${CODEX_PROXY_PROVIDER_ID}"`,
    `${p}.name="Tandem account pool"`,
    `${p}.base_url="${baseUrl}"`,
    `${p}.env_key="${CODEX_PROXY_TOKEN_VAR}"`,
    `${p}.wire_api="responses"`,
    `${p}.requires_openai_auth=false`,
    `${p}.supports_websockets=false`,
    `shell_environment_policy.set.${CODEX_PROXY_TOKEN_VAR}=""`,
  ];
  return [...CODEX_APP_SERVER_ARGS, ...overrides.flatMap((o) => ["-c", o])];
}

/** The child env of a proxied app-server: today's (never an API key, no `OCW_*`) plus the credential. */
export function codexProxyEnv(
  base: NodeJS.ProcessEnv | Record<string, string | undefined>,
  token: string,
): Record<string, string | undefined> {
  return { ...codexChildEnv(base, false), [CODEX_PROXY_TOKEN_VAR]: token };
}
