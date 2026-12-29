// Fixture of `ocw.windows-visible-console`: a program started without `windowsHide: true` opens a terminal on Windows.
import { execFile, execFileSync, spawn } from "node:child_process";

declare const spawnFn: typeof spawn;
const done = () => {};

// ruleid: ocw.windows-visible-console
spawn("codex", ["app-server"]);
// ruleid: ocw.windows-visible-console
spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
// ruleid: ocw.windows-visible-console
spawnFn("powershell.exe", ["-File", "install.ps1"], { shell: false });
// ruleid: ocw.windows-visible-console
execFile("git", ["--version"], { timeout: 1000 }, done);
// ruleid: ocw.windows-visible-console
execFileSync("git", ["--version"], { encoding: "utf8" });

// ok: ocw.windows-visible-console
spawn("codex", ["app-server"], { stdio: "pipe", windowsHide: true });
// ok: ocw.windows-visible-console
spawnFn("powershell.exe", ["-File", "install.ps1"], { shell: false, windowsHide: true });
// ok: ocw.windows-visible-console
execFile("git", ["--version"], { timeout: 1000, windowsHide: true }, done);
