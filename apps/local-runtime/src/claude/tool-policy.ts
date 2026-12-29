import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OCW_MCP_SERVER } from "@ocw/contracts";
import { type FolderAdapterGrant, workerFileAllowed } from "../local-folders/adapter-guard.js";
import { workspaceToolLabel } from "../ocw-mcp/tools.js";
// Tool-input helpers for the Claude Code adapter: secret-path deny rules, path extraction and
// human summaries for tool.started / approval.requested.

import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { isSecretBasename, WORK_PROMPT_UPLOADS_DIR, workSessionFilePathRefusal } from "@ocw/contracts";
import { resolveSessionPath } from "../session-files.js";

// 07.17.1.1 (PD-09): the secret base-name rule (`.env*` but the templates, private keys, keychains, rc files) lives
// once in `@ocw/contracts` (`isSecretBasename`), shared with the bot file exchange's deny list both ways.

/**
 * `.env` templates: a path named so is never a secret (checked first, as before 07.17.1.1), and a Glob/Grep pattern
 * naming one is allowed. The same rule `isSecretBasename` applies.
 */
const ENV_TEMPLATE_ALLOW = /^\.env\.(example|sample|template|dist)$/i;

/** Directories (relative to $HOME) whose contents are always off-limits. */
const SECRET_HOME_DIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".ocw",
  "Library/Keychains",
  ".config/gh",
  ".docker",
  ".kube",
];

/** Substrings that, inside a shell command, indicate an attempt to touch secrets. */
const SECRET_COMMAND_PATTERNS: RegExp[] = [
  /(^|[\s"'=/<>|;&(])\.env(\.[A-Za-z0-9_-]+)?(?=$|[\s"';|&)<>])/,
  /\.ssh\//,
  /(^|[\s"'=/])\.ssh(?=$|[\s"';|&)])/,
  /\.pem\b/,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/,
  /Library\/Keychains/,
  /\bsecurity\s+(find|dump|export)-/,
  /\.aws\/credentials/,
  /\bprintenv\b/,
  /^\s*env\s*($|[|;&])/,
];

const ENV_TEMPLATE_IN_COMMAND = /\.env\.(example|sample|template|dist)\b/g;

export function isSecretPath(p: string, cwd: string, home: string = homedir()): boolean {
  if (!p) return false;
  const expanded = p.startsWith("~/") ? `${home}/${p.slice(2)}` : p;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  const name = basename(abs);
  if (ENV_TEMPLATE_ALLOW.test(name)) return false;
  if (isSecretBasename(name)) return true;
  for (const dir of SECRET_HOME_DIRS) {
    const root = resolve(home, dir);
    if (abs === root || abs.startsWith(root + sep)) return true;
  }
  return false;
}

// ADR-0045 names uploads relative to the session. Only recognize a complete literal path, never
// a suffix of a home path, a shell expansion or a traversal. Check every occurrence independently.
function uploadReference(command: string, at: number, cwd: string): string | null {
  const before = command.slice(0, at);
  const absolutePrefix = `${cwd}/`;
  const prefix = before.endsWith(absolutePrefix) ? absolutePrefix : before.endsWith("./") ? "./" : "";
  const start = at - prefix.length;
  const quote = command[start - 1];
  const quoted = quote === "'" || quote === '"';
  const boundary = start - (quoted ? 1 : 0);
  if (boundary > 0 && !/[\s(=,;|&<>]/.test(command[boundary - 1] ?? "")) return null;
  const rest = command.slice(at);
  const end = quoted ? rest.indexOf(quote) : rest.search(/[\s);|&<>]/);
  if (quoted && (end < 0 || !/^[\s),;|&<>]?$/.test(rest[end + 1] ?? ""))) return null;
  const path = end < 0 ? rest : rest.slice(0, end);
  const directory = `${WORK_PROMPT_UPLOADS_DIR}/`;
  if (path === WORK_PROMPT_UPLOADS_DIR || path === directory) return WORK_PROMPT_UPLOADS_DIR;
  if (!path.startsWith(directory)) return null;
  const name = path.slice(directory.length);
  return /[/$\\\x60*?{}[\]]/.test(name) ? null : path;
}

export async function commandTouchesSecrets(
  command: string,
  cwd: string | null,
  home = homedir(),
): Promise<boolean> {
  const scrubbed = command.replace(ENV_TEMPLATE_IN_COMMAND, "");
  if (SECRET_COMMAND_PATTERNS.some((re) => re.test(scrubbed))) return true;
  if (!command.includes(".ocw/")) return false;
  if (!cwd || /\b(cd|pushd|popd|chdir)\b/.test(command)) return true;
  try {
    const realHome = await realpath(home);
    for (const match of command.matchAll(/\.ocw\//g)) {
      const rel = uploadReference(command, match.index, cwd);
      if (!rel) return true;
      const { target, root, relReal } = await resolveSessionPath(cwd, rel, { create: false });
      if (relReal !== rel || isSecretPath(WORK_PROMPT_UPLOADS_DIR, root, realHome)) return true;
      const entry = await lstat(target);
      if (rel === WORK_PROMPT_UPLOADS_DIR ? !entry.isDirectory() : !entry.isFile()) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** File-system paths a tool call will touch, as given by the model (absolute or relative). */
export function extractPaths(_toolName: string, input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    const v = str(input[key]);
    if (v) out.push(v);
  }
  return [...new Set(out)];
}

/** Returns a deny reason if the tool call touches a secret path, else null. */
export async function secretDenyReason(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  home: string = homedir(),
): Promise<string | null> {
  for (const p of extractPaths(toolName, input)) {
    if (isSecretPath(p, cwd, home))
      return `Access to secret files is blocked by workspace policy (${basename(p)}).`;
  }
  const pattern = str(input.pattern);
  if ((toolName === "Glob" || toolName === "Grep") && pattern && /(^|\/)\.env(\.|$|\*)/.test(pattern)) {
    if (!ENV_TEMPLATE_ALLOW.test(basename(pattern)))
      return "Searching secret files is blocked by workspace policy.";
  }
  const command = str(input.command);
  if (command && (await commandTouchesSecrets(command, cwd, home))) {
    return "Shell access to secret files or environment dumps is blocked by workspace policy.";
  }
  return null;
}

/**
 * Static deny rules passed to Claude Code settings. Enforced by the CLI even for tools that the
 * permission mode auto-allows (so `canUseTool` never sees them). The PreToolUse hook is the
 * second line of defence.
 */
export function secretDenyRules(): string[] {
  const rules: string[] = [];
  for (const tool of ["Read", "Edit", "Write"]) {
    rules.push(
      `${tool}(**/.env)`,
      `${tool}(**/.env.local)`,
      `${tool}(**/.env.*.local)`,
      `${tool}(**/.env.production)`,
      `${tool}(**/.env.development)`,
      `${tool}(**/*.pem)`,
      `${tool}(**/*.key)`,
      `${tool}(~/.ssh/**)`,
      `${tool}(~/.aws/**)`,
      `${tool}(~/.gnupg/**)`,
      `${tool}(~/.ocw/**)`,
      `${tool}(~/Library/Keychains/**)`,
    );
  }
  return rules;
}

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** One-line human summary of a tool call. Paths are made repo-relative later by sanitizeEvent. */
export function summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
  if (workspaceToolLabel(toolName)) return "Workspace";
  const filePath = str(input.file_path) ?? str(input.notebook_path);
  switch (toolName) {
    case "Bash": {
      const desc = str(input.description);
      const cmd = clip(str(input.command) ?? "", 300);
      return desc ? `${desc}: $ ${cmd}` : `$ ${cmd}`;
    }
    case "Read":
      return `Read ${filePath ?? "?"}`;
    case "Write":
      return `Write ${filePath ?? "?"}`;
    case "Edit":
    case "MultiEdit":
      return `Edit ${filePath ?? "?"}`;
    case "NotebookEdit":
      return `Edit notebook ${filePath ?? "?"}`;
    case "Glob":
      return `Find files ${str(input.pattern) ?? ""}${str(input.path) ? ` in ${input.path as string}` : ""}`;
    case "Grep":
      return `Search "${clip(str(input.pattern) ?? "", 120)}"${str(input.path) ? ` in ${input.path as string}` : ""}`;
    case "WebFetch":
      return `Fetch ${str(input.url) ?? "?"}`;
    case "WebSearch":
      return `Web search "${clip(str(input.query) ?? "", 120)}"`;
    case "Task":
    case "Agent":
      return `Sub-agent: ${clip(str(input.description) ?? str(input.prompt) ?? "", 200)}`;
    case "TodoWrite":
      return "Update task list";
    case "ExitPlanMode":
      return `Proposed plan:\n${(str(input.plan) ?? "").slice(0, 4000)}`;
    default: {
      let json = "";
      try {
        json = JSON.stringify(input);
      } catch {
        json = "[unserialisable input]";
      }
      return `${toolName} ${clip(json, 300)}`;
    }
  }
}

export const FOLDER_CLAUDE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "Skill"];
/** Do not rely on the CLI's automatic permission mode for the folder scope. */
export function folderToolDenyReason(
  grant: FolderAdapterGrant,
  tool: string,
  input: Record<string, unknown>,
) {
  const refuse = "This operation is unavailable for a private folder.";
  try {
    grant.check();
  } catch {
    return refuse;
  }
  if (!FOLDER_CLAUDE_TOOLS.includes(tool)) return refuse;
  const paths = extractPaths(tool, input);
  if (["Edit", "Write", "Read"].includes(tool) && paths.length === 0) return refuse;
  if (
    paths.some(
      (path) =>
        !workerFileAllowed(grant.cwd, path) &&
        !(["Glob", "Grep"].includes(tool) && (path === "." || path === grant.cwd)),
    )
  )
    return refuse;
  return null;
}

export const READ_ONLY_CLAUDE_TOOLS = ["Read", "Glob", "Grep"];

/**
 * What a search of a whole directory leaves out in a read-only session: the CLI applies its Read rules to Glob and Grep.
 * The names of `workSessionFilePathRefusal`, which decides every path given by name.
 */
export function readOnlyDenyRules(): string[] {
  return [
    ".env",
    ".env.*",
    "*.pem",
    "*.p12",
    "*.pfx",
    "*.key",
    "id_rsa*",
    "id_dsa*",
    "id_ecdsa*",
    "id_ed25519*",
    "*.keychain",
    "*.keychain-db",
    ".netrc",
    ".npmrc",
    ".pypirc",
    "credentials",
    "credentials.json",
    ".credentials.json",
    "device-token",
    ".mcp.json",
    ".git/**",
    ".ocw-worktrees/**",
    ".claude/**",
    ".codex/**",
  ].map((name) => `Read(**/${name})`);
}

/**
 * ADR-0173: a session that only reads. Deny by default: the three tools above, and only on paths whose real place is
 * inside the project. Its prompt carries what other people wrote, so nothing here depends on the model behaving.
 */
export async function readOnlyDenyReason(
  cwd: string,
  tool: string,
  input: Record<string, unknown>,
): Promise<string | null> {
  if (!READ_ONLY_CLAUDE_TOOLS.includes(tool)) return "This session can only read the files of the project.";
  const outside = "This session can only read inside the project.";
  const paths = extractPaths(tool, input);
  if (tool === "Read" && paths.length === 0) return outside;
  for (const pattern of [tool === "Glob" ? str(input.pattern) : undefined, str(input.glob)])
    if (pattern && (/^[/~\\]|^[A-Za-z]:/.test(pattern) || pattern.split(/[/\\{},]/).includes("..")))
      return outside;
  const closed = "This session cannot read that part of the project.";
  // A glob that names a secret. The rules above keep every other search away from them.
  for (const part of (tool === "Grep" ? (str(input.glob) ?? "") : "").split(/[/\\{},\s]/))
    if (part && [part, part.replace(/[*?]/g, "")].some((name) => isSecretBasename(name))) return closed;
  try {
    const root = await realpath(cwd);
    for (const path of paths) {
      if (path.startsWith("~")) return outside;
      const real = await realpath(resolve(cwd, path));
      if (real !== root && !real.startsWith(root + sep)) return outside;
      // Of the real file: a link with an innocent name may point at a secret.
      if (workSessionFilePathRefusal(relative(root, real).split(sep).join("/"))) return closed;
    }
  } catch {
    return "There is no such file in the project.";
  }
  return null;
}

/** Check the local project's declarations before every registration. A malformed
 * server file is not proof that the reserved alias is free. Never run a command here. */
export function projectReservesWorkspace(cwd: string, server: string = OCW_MCP_SERVER): boolean {
  for (const rel of [".mcp.json", ".claude/settings.json", ".claude/settings.local.json"]) {
    try {
      const path = join(cwd, rel);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || stat.size > 256 * 1024) return true;
      const data: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) return true;
      if (!("mcpServers" in data)) continue;
      const servers = data.mcpServers;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) return true;
      if (Object.keys(servers).some((key) => key.normalize("NFKC").trim().toLowerCase() === server))
        return true;
    } catch {
      return true;
    }
  }
  return false;
}
