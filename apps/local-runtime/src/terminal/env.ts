// What a terminal starts with (ADR-0203): the person's own login shell and an allowlisted environment. The daemon's
// environment holds its settings, `service.env` keys and proxy credentials; none of them is passed on. The login shell
// reads the person's own profile, so their PATH and settings come from there as in any other terminal.

import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";

const POSIX = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "LANG",
  "TMPDIR",
  "TZ",
  "SSH_AUTH_SOCK",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
];
const WINDOWS = [
  "ALLUSERSPROFILE",
  "APPDATA",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "COMPUTERNAME",
  "COMSPEC",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PSMODULEPATH",
  "PUBLIC",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
];
const LOCALE = /^LC_[A-Z]+$/;

/** The allowlisted part of `parent`: what the terminal host, and then each shell, gets. */
export function terminalEnv(
  parent: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const allowed = new Set(platform === "win32" ? WINDOWS : POSIX);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    const name = platform === "win32" ? key.toUpperCase() : key;
    if (value !== undefined && (allowed.has(name) || LOCALE.test(name))) env[key] = value;
  }
  return env;
}

/** A shell's whole environment, from the host's own (already allowlisted) one. */
export function shellEnv(host: NodeJS.ProcessEnv, shell: string): Record<string, string> {
  const env = terminalEnv(host);
  if (process.platform !== "win32") {
    env.SHELL = shell;
    // A service without a locale would draw every accent as "?".
    if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "C.UTF-8";
  }
  return { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "tandem" };
}

const NO_LOGIN = new Set(["false", "nologin", "sync", "halt", "shutdown"]);
/** Shells that take `-l`; any other starts with no arguments. */
const LOGIN = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);

export function loginShell(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSync(powershell)) return { file: powershell, args: ["-NoLogo"] };
    return { file: env.ComSpec ?? env.COMSPEC ?? join(root, "System32", "cmd.exe"), args: [] };
  }
  let own: string | null = null;
  try {
    own = userInfo().shell;
  } catch {
    // An account without a passwd entry.
  }
  const usable = (path: string | null | undefined): path is string =>
    !!path?.startsWith("/") && !NO_LOGIN.has(basename(path)) && existsSync(path);
  const file = [own, env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"].find(usable) ?? "/bin/sh";
  return { file, args: LOGIN.has(basename(file)) ? ["-l"] : [] };
}
