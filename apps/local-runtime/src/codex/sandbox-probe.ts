import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ExecResult } from "../claude/detect.js";

const MAX_OUTPUT = 64 * 1024;
const DEADLINE_MS = 5000;
const refused = (): ExecResult => ({ code: null, stdout: "", stderr: "" });

interface ProbeOptions {
  cwd: string;
  env: Record<string, string>;
  maxBuffer: number;
  signal: AbortSignal;
}
export type ProbeExec = (
  file: string,
  args: string[],
  timeoutMs: number,
  options: ProbeOptions,
) => Promise<ExecResult>;

// Only the selected Codex CLI and its helpers enter this fresh process group. Retain no diagnostics.
const run: ProbeExec = (file, args, _deadline, options) =>
  new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bytes = 0;
    let invalid = false;
    function stop() {
      invalid = true;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    options.signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", stop); // test(1) succeeds silently
    child.stderr.on("data", (data: Buffer) => {
      bytes += data.byteLength;
      if (bytes > options.maxBuffer) stop();
    });
    child.once("error", () => {
      invalid = true;
    });
    child.once("close", (code) => {
      options.signal.removeEventListener("abort", stop);
      resolve(invalid ? refused() : { ...refused(), code });
    });
  });

function searchPath(): string {
  return (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute).join(delimiter);
}

/** A device-local identity. A relink or an in-place change invalidates the old result. */
function identity(file: string | null): string | null {
  if (!file || !isAbsolute(file)) return null;
  try {
    const real = realpathSync(file);
    const info = statSync(real, { bigint: true });
    if (!info.isFile()) return null;
    accessSync(real, constants.X_OK);
    return JSON.stringify(
      [file, real, info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size, searchPath()].map(String),
    );
  } catch {
    return null;
  }
}

export interface SandboxOptions {
  platform?: NodeJS.Platform;
  release?: string;
  exec?: ProbeExec;
  timeoutMs?: number;
  transparentTcp?: boolean;
}

/**
 * The host command selects the real Linux backend, including system or bundled bubblewrap.
 * The ordinary adapter requests no transparent TCP. That route has its own additional host
 * requirements and must pass the actual relay path if enabled. Folder workers qualify separately.
 */
export class CodexSandboxProbe {
  private verified: string | null = null;
  private epoch = 0;
  private readonly linux: boolean;
  private readonly wsl1: boolean;
  constructor(private readonly options: SandboxOptions = {}) {
    this.linux = (options.platform ?? process.platform) === "linux";
    const kernel = options.release ?? release();
    this.wsl1 = /microsoft|wsl/i.test(kernel) && !/microsoft-standard|wsl2/i.test(kernel);
  }
  invalidate(): void {
    this.epoch++;
    this.verified = null;
  }
  ready(file: string | null): boolean {
    return !this.linux || (this.verified !== null && this.verified === identity(file));
  }

  /** Bind the rest of discovery to this exact install before any asynchronous version or login checks. */
  begin(file: string): (installed: boolean) => Promise<boolean> {
    if (!this.linux) return async () => true;
    const epoch = ++this.epoch;
    const before = identity(file);
    return (installed) => this.qualify(file, epoch, installed ? before : null);
  }

  private async qualify(file: string, epoch: number, before: string | null): Promise<boolean> {
    if (epoch !== this.epoch) return false;
    if (this.wsl1 || !before || before !== identity(file)) {
      this.verified = null;
      return false;
    }
    let root: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let ok = false;
    try {
      root = mkdtempSync(join(tmpdir(), "ocw-codex-sandbox-"));
      const home = join(root, "profile");
      // Codex refuses to create its helper aliases under TMPDIR. Keep both directories private and disposable.
      const temp = join(root, "tmp");
      mkdirSync(temp, { mode: 0o700 });
      mkdirSync(home, { mode: 0o700 });
      accessSync(root, constants.W_OK);
      // The directory is writable outside the sandbox. It must be read-only inside it.
      // No shell, project, configured profile, model, credential or network request.
      const args = [
        "-c",
        'sandbox_mode="read-only"',
        "sandbox",
        ...(this.options.transparentTcp ? ["--transparent-tcp"] : []),
        "--",
        "/usr/bin/test",
        "!",
        "-w",
        ".",
      ];
      const deadline = Math.min(DEADLINE_MS, this.options.timeoutMs ?? DEADLINE_MS);
      const timeout = new Promise<ExecResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(refused());
        }, deadline);
      });
      const result = await Promise.race([
        timeout,
        (this.options.exec ?? run)(file, args, deadline, {
          cwd: root,
          env: { HOME: root, CODEX_HOME: home, TMPDIR: temp, LANG: "C", PATH: searchPath() },
          maxBuffer: MAX_OUTPUT,
          signal: controller.signal,
        }),
      ]);
      ok = result.code === 0 && result.stdout === "" && Buffer.byteLength(result.stderr) <= MAX_OUTPUT;
    } catch {
      ok = false;
    } finally {
      if (timer) clearTimeout(timer);
      if (root)
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          ok = false;
        }
    }
    if (epoch !== this.epoch) return false;
    this.verified = ok && before === identity(file) ? before : null;
    return this.verified !== null;
  }
}
