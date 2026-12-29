// ADR-0134: installing a missing Claude Code or Codex with the vendor's own installer. No network and no real
// installer here: the "official script" is a few shell lines served by a fake fetch, run in a scratch home.

import { type SpawnOptions, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstallResolution, resolveInstall } from "./install-method.js";
import { fetchInstallScript, type InstallerOptions, runInstall } from "./installer.js";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-installer-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const resolve = (runtime: "claude-code" | "codex"): InstallResolution =>
  resolveInstall(runtime, {
    home,
    env: { PATH: "/usr/bin:/bin" },
    canInstall: true,
    which: (name) => {
      const p = join(home, ".local", "bin", name);
      return existsSync(p) ? p : null;
    },
  });

/** What Claude's script does, in miniature: the version it was given, in the native layout. */
const CLAUDE = `#!/bin/bash
set -e
v="$1"; d="$HOME/.local/share/claude/versions"
env | cut -d= -f1 | sort > "$HOME/env.txt"
mkdir -p "$d" "$HOME/.local/bin"
printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "$v" > "$d/$v"; chmod +x "$d/$v"
ln -s "$d/$v" "$HOME/.local/bin/claude"
echo "installed in $HOME/.local/bin"
`;
const CODEX = `#!/bin/sh
set -eu
[ "$CODEX_NON_INTERACTIVE" = 1 ]
r="$HOME/.codex/packages/standalone/releases/$CODEX_RELEASE-x/bin"
mkdir -p "$r" "$HOME/.local/bin"
printf '#!/bin/sh\\necho "codex-cli %s"\\n' "$CODEX_RELEASE" > "$r/codex"; chmod +x "$r/codex"
ln -s "$r/codex" "$HOME/.local/bin/codex"
`;

const serve = (body: string, urls: string[] = []): typeof fetch =>
  (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(body, { status: 200 });
  }) as typeof fetch;

function run(runtime: "claude-code" | "codex", script: string, over: Partial<InstallerOptions> = {}) {
  return runInstall({
    resolution: resolve(runtime),
    candidate: runtime === "codex" ? "0.190.0" : "2.1.357",
    lockDir: join(home, "locks"),
    home,
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, OCW_TOKEN: "x", ANTHROPIC_API_KEY: "x" },
    reResolve: () => resolve(runtime),
    fetchFn: serve(script),
    ...over,
  });
}

describe.skipIf(process.platform === "win32")("runInstall", () => {
  it("Claude Code: runs the official script for exactly the checked version, with a filtered environment", async () => {
    const urls: string[] = [];
    const r = await run("claude-code", CLAUDE, { fetchFn: serve(CLAUDE, urls) });
    expect(r).toMatchObject({ outcome: "succeeded", fromVersion: null, toVersion: "2.1.357" });
    expect(r.output).not.toContain(home);
    expect(urls).toEqual(["https://claude.ai/install.sh"]);
    expect(resolve("claude-code")).toMatchObject({ method: "native", canUpdate: true });
    const names = readFileSync(join(home, "env.txt"), "utf8").split("\n");
    expect(names).not.toContain("OCW_TOKEN");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    // The downloaded script is gone.
    expect(readdirSync(home).filter((f) => f.startsWith("ocw-install-"))).toEqual([]);
  });

  it("Codex: the version and the no-questions flag go in the environment", async () => {
    const urls: string[] = [];
    const r = await run("codex", CODEX, { fetchFn: serve(CODEX, urls) });
    expect(r).toMatchObject({ outcome: "succeeded", toVersion: "0.190.0" });
    expect(urls).toEqual(["https://chatgpt.com/codex/install.sh"]);
    expect(resolve("codex")).toMatchObject({ method: "codex_standalone", canUpdate: true });
  });

  it("installed by someone else meanwhile: nothing runs", async () => {
    const input = resolve("claude-code");
    await run("claude-code", CLAUDE);
    const urls: string[] = [];
    const r = await run("claude-code", CLAUDE, { resolution: input, fetchFn: serve(CLAUDE, urls) });
    expect(r).toMatchObject({ outcome: "unchanged", toVersion: "2.1.357" });
    expect(urls).toEqual([]);
  });

  it("says why it failed: script error, nothing installed, no download, not a version", async () => {
    expect(await run("claude-code", "#!/bin/bash\necho no space left >&2\nexit 3\n")).toMatchObject({
      outcome: "failed",
      error: "the installer exited with code 3",
      output: expect.stringContaining("no space left"),
    });
    expect(await run("claude-code", "#!/bin/bash\nexit 0\n")).toMatchObject({
      outcome: "failed",
      error: "the installer ended but the CLI was not found",
    });
    const offline = (async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch;
    expect(await run("claude-code", CLAUDE, { fetchFn: offline })).toMatchObject({
      outcome: "failed",
      error: "could not download the official installer",
    });
    expect(await run("claude-code", CLAUDE, { candidate: "latest; rm -rf ~" })).toMatchObject({
      outcome: "failed",
    });
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it("on Windows PowerShell runs without a window: the daemon has no console to share", async () => {
    const started: { file: string; options: SpawnOptions }[] = [];
    const spawnFn = ((file: string, _args: readonly string[], options: SpawnOptions) => {
      started.push({ file, options });
      return spawn(process.execPath, ["-e", ""], options);
    }) as typeof spawn;
    await run("claude-code", "param()\n", { platform: "win32", spawnFn });
    expect(started).toEqual([
      {
        file: expect.stringContaining("powershell.exe"),
        options: expect.objectContaining({ windowsHide: true }),
      },
    ]);
  });

  it("an installer that hangs is stopped with everything it started", async () => {
    const r = await run("claude-code", "#!/bin/bash\nsleep 30 & wait\n", {
      timeoutMs: 200,
      killGraceMs: 200,
    });
    expect(r).toMatchObject({ outcome: "failed", error: "the install timed out" });
  }, 10_000);
});

describe("fetchInstallScript", () => {
  const hops = (map: Record<string, Response>): typeof fetch =>
    (async (url: string | URL | Request) =>
      map[String(url)] ?? new Response("", { status: 404 })) as typeof fetch;
  const to = (location: string) => new Response(null, { status: 302, headers: { location } });
  const START = "https://claude.ai/install.sh";

  it("follows a redirect only inside the vendor's own domains, over https", async () => {
    const ok = "https://downloads.claude.ai/bootstrap.sh";
    expect(
      await fetchInstallScript(
        "claude-code",
        "linux",
        hops({ [START]: to(ok), [ok]: new Response("#!/bin/bash\n") }),
      ),
    ).toBe("#!/bin/bash\n");
    for (const bad of [
      "https://evil.example/x.sh",
      "https://notclaude.ai/x.sh",
      "http://downloads.claude.ai/x.sh",
    ]) {
      const f = hops({ [START]: to(bad), [bad]: new Response("#!/bin/bash\n") });
      expect(await fetchInstallScript("claude-code", "linux", f)).toBeNull();
    }
    expect(await fetchInstallScript("claude-code", "linux", hops({ [START]: to(START) }))).toBeNull();
  });

  it("refuses a page, an empty body and anything huge", async () => {
    for (const body of ["<!DOCTYPE html><html>", "", `#!/bin/sh\n${"x".repeat(2 * 1024 * 1024)}`]) {
      expect(await fetchInstallScript("codex", "linux", serve(body))).toBeNull();
    }
    expect(await fetchInstallScript("codex", "win32", serve("<html>"))).toBeNull();
    const urls: string[] = [];
    expect(await fetchInstallScript("codex", "win32", serve("param()\n", urls))).toBe("param()\n");
    expect(urls).toEqual(["https://chatgpt.com/codex/install.ps1"]);
  });
});
