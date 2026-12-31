// Runs the real browser agent (agent.mjs + the browser-engine files the image copies next to it) as a local process, so
// tests drive a real Chromium without building the image. The Chromium is Playwright's own headless shell; a wrapper
// adds test-only switches (the local login site's names and its throwaway certificate). Nothing in the agent changes.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const engine = join(ROOT, "packages/browser-engine");
const require = createRequire(join(engine, "package.json"));

/** Playwright's headless shell for the pinned playwright-core, or null when it is not installed (tests skip). */
export function headlessShell() {
  const chrome = require("playwright-core").chromium.executablePath();
  const build = /^(.*)[/\\]chromium-(\d+)[/\\]/.exec(chrome);
  if (!build) return null;
  const dir = join(build[1], `chromium_headless_shell-${build[2]}`);
  if (!existsSync(dir)) return null;
  const shell = readdirSync(dir, { recursive: true }).find((f) =>
    /(^|[/\\])(chrome-)?headless[_-]shell$/.test(f),
  );
  return shell ? join(dir, shell) : null;
}

export class NativeAgent {
  /** `clearPort`: a local site without encryption. */
  constructor({ sitePort, clearPort, executable = headlessShell() }) {
    this.dir = mkdtempSync(join(tmpdir(), "ocw-agent-"));
    const from = [
      ...[
        "package.json",
        "agent.mjs",
        "private-signin.mjs",
        "signin-form.mjs",
        "signin-proof.mjs",
        "publication.mjs",
      ].map((f) => join(ROOT, "infra/sandbox/browser", f)),
      ...["redact.mjs", "capture.mjs", "world.mjs", "site.mjs"].map((f) => join(engine, "src", f)),
    ];
    for (const f of from) copyFileSync(f, join(this.dir, f.split("/").at(-1)));
    symlinkSync(join(engine, "node_modules"), join(this.dir, "node_modules"));
    const wrapper = join(this.dir, "chrome.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec "${executable}" "$@" --ignore-certificate-errors --host-resolver-rules="MAP *.test:443 127.0.0.1:${sitePort}${clearPort ? `, MAP *.test:80 127.0.0.1:${clearPort}` : ""}"\n`,
    );
    chmodSync(wrapper, 0o755);
    this.env = {
      PATH: process.env.PATH,
      HOME: this.dir,
      TMPDIR: this.dir,
      OCW_BROWSER_EXECUTABLE: wrapper,
      OCW_BROWSER_RUNTIME: "runc",
    };
    this.stdout = "";
    this.stderr = "";
    this.start();
  }

  start() {
    this.frames = 0;
    this.events = [];
    this.pending = new Map();
    this.nextId = 1;
    let buf = Buffer.alloc(0);
    this.proc = spawn(process.execPath, [join(this.dir, "agent.mjs")], {
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.ready = new Promise((ok, no) => {
      this.proc.once("exit", (code) => no(new Error(`agent exited ${code}: ${this.stderr.slice(-500)}`)));
      this.onReady = ok;
    });
    this.ready.catch(() => {});
    this.proc.stderr.on("data", (c) => {
      this.stderr += c;
    });
    this.proc.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(0)) {
        const end = 5 + buf.readUInt32BE(0);
        const type = buf[4];
        const payload = buf.subarray(5, end);
        buf = buf.subarray(end);
        if (type === 0) {
          this.frames += 1;
          continue;
        }
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.event) {
          this.events.push(msg);
          this.onEvent?.(msg);
          if (msg.event === "ready") this.onReady();
        } else {
          this.pending.get(msg.id)?.(msg);
          this.pending.delete(msg.id);
        }
      }
    });
  }

  async call(op, input = {}) {
    await this.ready;
    const id = this.nextId++;
    const answer = new Promise((ok) => this.pending.set(id, ok));
    this.proc.stdin.write(`${JSON.stringify({ id, op, ...input })}\n`);
    return answer;
  }

  async ok(op, input) {
    const res = await this.call(op, input);
    if (!res.ok) throw Object.assign(new Error(`${op}: ${res.error.code}`), { code: res.error.code });
    return res.result;
  }

  /** Kills the pages' own processes, as a page that runs out of memory does; the browser stays. */
  crashPages() {
    const all = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
      .split("\n")
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .filter(Boolean)
      .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
    const mine = new Set([this.proc.pid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all)
        if (mine.has(p.ppid) && !mine.has(p.pid)) {
          mine.add(p.pid);
          grew = true;
        }
    }
    for (const p of all)
      if (mine.has(p.pid) && p.command.includes("--type=renderer")) process.kill(p.pid, "SIGKILL");
  }

  /** What a container restart does to the browser: killed, nothing kept. */
  async kill() {
    const gone = new Promise((ok) => this.proc.once("exit", ok));
    this.proc.kill("SIGKILL");
    await gone;
  }

  async restart() {
    await this.kill();
    this.start();
    await this.ready;
  }

  async close() {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      const gone = new Promise((ok) => this.proc.once("exit", ok));
      this.proc.stdin.end();
      setTimeout(() => this.proc.kill("SIGKILL"), 5_000).unref();
      await gone;
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}
