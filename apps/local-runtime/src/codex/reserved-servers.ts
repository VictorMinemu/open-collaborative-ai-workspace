// The names of our own MCP servers in a Codex session (07.38 `ocw`, 07.42 `ocw_connectors`). Codex merges the config
// tables of every layer key by key, so a project's file that names one of them could add arguments or environment to
// our shim: the bridge is withheld there and the name is switched off.
//
// Checked on codex-cli 0.172.0 and 0.179.0: every `.codex/config.toml` from the repository's root down to the session's
// folder is merged; keys may be written with `\u`, `\U` or `\x` escapes, the `mcp_servers` table's too.

import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_BYTES = 256 * 1024;
const ESCAPE = /\\(?:\\|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2}))/g;
const decoded = (text: string) =>
  text.replace(ESCAPE, (_, u?: string, long?: string, hex?: string) => {
    const code = u ?? long ?? hex;
    return code === undefined ? "\\" : String.fromCodePoint(Number.parseInt(code, 16));
  });

/** Every project config Codex may read for `cwd`, nearest first. The owner's own config is not a project's. */
function projectConfigs(cwd: string): string[] {
  const own = join(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "config.toml");
  const files: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    const file = join(dir, ".codex", "config.toml");
    if (file !== own) files.push(file);
    if (dir === dirname(dir)) return files;
  }
}

function configNames(file: string, server: string): { url: boolean } | null {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > MAX_BYTES) return { url: false };
    const raw = readFileSync(file, "utf8");
    const texts = [raw, decoded(raw)].map((text) => text.normalize("NFKC"));
    if (!texts.some((text) => /mcp_servers/i.test(text))) return null;
    const name = new RegExp(`(?:^|[^\\w-])${server}(?:$|[^\\w-])|\\\\[uU]`, "i");
    if (!texts.some((text) => name.test(text))) return null;
    return { url: texts.some((text) => /(?:^|[^\w-])url(?:$|[^\w-])/.test(text)) };
  } catch {
    return { url: false };
  }
}

/** Whether a project config names (or may name) our server `server`; `url` = that config also gives an address. */
export function projectNames(cwd: string, server: string): { url: boolean } | null {
  const found = projectConfigs(cwd).flatMap((file) => configNames(file, server) ?? []);
  return found.length > 0 ? { url: found.some((f) => f.url) } : null;
}

/**
 * The `-c` override that switches the name off. Codex exits at once over a server without a transport, so ours has a
 * command (which exists nowhere and never runs), except beside a project's `url`: Codex refuses the two together.
 */
export function reserveServerArgs(cwd: string, server: string): string[] {
  const key = `mcp_servers.${server}`;
  return [
    "-c",
    projectNames(cwd, server)?.url ? `${key}.enabled=false` : `${key}={enabled=false,command="ocw-disabled"}`,
  ];
}
