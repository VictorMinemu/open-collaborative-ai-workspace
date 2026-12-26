// ADR-0135: the computer owner's own Claude Code setup (`~/.claude`: skills, commands, agents, plugins, hooks, MCP
// servers, CLAUDE.md) in the turns that person writes, and what keeps it from approving anything for OCW.
//
// Probed 2026-12-26 on CLI 2.1.357 with a fake home and model: with the `user` settings source alone, a saved allow rule
// runs a command without `canUseTool`. With `managedSettings.allowManagedPermissionRulesOnly` the CLI drops the allow
// rules of every settings file (and the `allowed-tools` of personal skills) and asks again. It drops the deny and ask
// rules of those files, and of `--settings`, too: they are handed over here, in the managed tier, where they count.
//
// Two more ways in a settings file to approve something without a rule (same probe). A sandbox that lets its commands run
// unasked: turned off in the flag settings (`PERSONAL_SETUP_PINS`). Folders added to the workspace, whose files are read
// (and in Accept edits written) unasked, and guidance for auto mode's own judge: nothing outranks them, so a setup with
// one of them is not loaded (`personalSetupUnsuitable`).
//
// The SDK drops `managedSettings` on a computer whose administrator manages Claude Code, and an older CLI may not know
// the key. So nothing is assumed: `personalRulesIgnored` asks the running CLI, and without a yes the setup is not used.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_POOL_PINNED_EMPTY_VARS, CLAUDE_POOL_STRIPPED_VARS } from "./pool-env.js";
import { secretDenyRules } from "./tool-policy.js";

type Env = Record<string, string | undefined>;

/** How long the CLI may take to start with the setup (its plugins and servers) and answer about its rules. */
export const PERSONAL_SETUP_CONFIRM_MS = 45_000;

/** Settings that choose the credential by running a command; no environment pin covers them. */
const CREDENTIAL_HELPERS = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "proxyAuthHelper",
];
const CREDENTIAL_VARS = new Set([
  ...CLAUDE_POOL_STRIPPED_VARS,
  ...CLAUDE_POOL_PINNED_EMPTY_VARS,
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
]);

const userDir = (env: Env) => env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The parsed settings file: null = none, "unreadable" = there is one and it cannot be read as settings. */
function settingsOf(dir: string): Record<string, unknown> | null | "unreadable" {
  let raw: string;
  try {
    raw = readFileSync(join(dir, "settings.json"), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : "unreadable";
  } catch {
    return "unreadable";
  }
}

/**
 * Whether the owner's settings choose the login, provider or address Claude Code uses. OCW chooses those (the device's
 * own login or the pool), so such a setup is not loaded: it could bill another account or send a pool credential away.
 */
function choosesLogin(settings: Record<string, unknown>): boolean {
  if (CREDENTIAL_HELPERS.some((key) => settings[key] !== undefined && settings[key] !== null)) return true;
  if (settings.env === undefined) return false;
  return !isRecord(settings.env) || Object.keys(settings.env).some((key) => CREDENTIAL_VARS.has(key));
}

/** Whether the owner's settings approve something that is no permission rule, so the lock below cannot turn it off. */
function widensAccess(settings: Record<string, unknown>): boolean {
  if (settings.autoMode !== undefined && settings.autoMode !== null) return true;
  if (settings.permissions === undefined) return false;
  if (!isRecord(settings.permissions)) return true;
  const folders = settings.permissions.additionalDirectories;
  return folders !== undefined && !(Array.isArray(folders) && folders.length === 0);
}

/** Whether the owner's setup must stay out: its settings choose the login, open more than the project, or are unreadable. */
export function personalSetupUnsuitable(env: Env): boolean {
  const settings = settingsOf(userDir(env));
  if (settings === null) return false;
  return settings === "unreadable" || choosesLogin(settings) || widensAccess(settings);
}

/**
 * Flag settings of a launch with the owner's setup, above every settings file: sandboxed commands ask like any other,
 * and only OCW follows or steers the session (no Remote Control, no copy on claude.ai).
 */
export const PERSONAL_SETUP_PINS = {
  sandbox: { autoAllowBashIfSandboxed: false },
  disableRemoteControl: true,
  autoUploadSessions: false,
} satisfies Settings;

const FILE_RULE = /^(Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep)\(\/(?!\/)(.*)\)$/s;

/** `/x` in a file rule is relative to the settings it was written in; from the managed tier it must be absolute (`//`). */
function anchored(rule: string, root: string): string {
  const match = FILE_RULE.exec(rule);
  if (!match) return rule;
  const base = root
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    .replace(/^\/+|\/+$/g, "");
  return `${match[1]}(//${base}/${match[2]})`;
}

function rulesOf(dir: string, root: string, kind: "deny" | "ask"): string[] {
  const settings = settingsOf(dir);
  if (settings === null || settings === "unreadable" || !isRecord(settings.permissions)) return [];
  const rules = settings.permissions[kind];
  return Array.isArray(rules)
    ? rules.filter((rule): rule is string => typeof rule === "string").map((rule) => anchored(rule, root))
    : [];
}

/**
 * The managed tier of a launch with the owner's setup: no settings file approves anything, and what the project and the
 * owner refuse or want to be asked about still counts, beside our own secret rules.
 */
export function personalSetupLock(cwd: string, env: Env): Settings {
  const user = userDir(env);
  const project = join(cwd, ".claude");
  const both = (kind: "deny" | "ask") => [...rulesOf(project, cwd, kind), ...rulesOf(user, user, kind)];
  const ask = [...new Set(both("ask"))];
  return {
    allowManagedPermissionRulesOnly: true,
    permissions: {
      deny: [...new Set([...secretDenyRules(), ...both("deny")])],
      ...(ask.length > 0 ? { ask } : {}),
    },
  };
}

/** The SDK's untyped `Query.listPermissionRules` (`list_permission_rules`, sdk.d.ts:4580-4806). */
export interface PermissionRulesQuery {
  initializationResult(): Promise<unknown>;
  listPermissionRules?(): Promise<unknown>;
}

/** True only when the running CLI itself says that it applies managed permission rules alone. */
export async function personalRulesIgnored(
  q: PermissionRulesQuery,
  timeoutMs = PERSONAL_SETUP_CONFIRM_MS,
): Promise<boolean> {
  if (!q.listPermissionRules) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });
  const answer = (async () => {
    await q.initializationResult();
    const response = await q.listPermissionRules?.();
    const state = isRecord(response) && isRecord(response.state) ? response.state : response;
    return isRecord(state) && state.managedOnly === true;
  })().catch(() => false);
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
