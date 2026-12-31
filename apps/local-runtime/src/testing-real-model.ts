import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll } from "vitest";
import type { Kind } from "./testing-real-cli";

/**
 * A fake model for the real CLIs, and what their tests look at. The file that uses it sets `FAKE_MODEL_CAPTURE_DIR`: the
 * fake numbers its answers only while it captures requests, and Claude Code runs a command id once. That line also gives
 * the file a worker of its own.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fake: Server;
export const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ocw-real-")));
beforeAll(async () => {
  const { createFakeModelServer } = await import("../../../infra/fake-model/server.mjs");
  fake = createFakeModelServer({});
  await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
});
export const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
afterAll(async () => {
  fake.closeAllConnections();
  await new Promise((done) => fake.close(done));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

export const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    }).startsWith("Z");
  } catch {
    return false;
  }
};
export const alive = (pids: number[]) => pids.some(running);
export const holding = (word: string) =>
  execFileSync("ps", ["-Awwo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26, windowsHide: true })
    .split("\n")
    .filter((line) => line.includes(word))
    .map((line) => Number.parseInt(line, 10));
export async function until(what: string, done: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await sleep(20);
  }
}

/** The fake model, which can also keep a request waiting. */
export async function model() {
  const state = { silent: null as RegExp | null, asked: [] as string[] };
  const held: (() => void)[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      if (req.method === "POST" && /messages(\?|$)|responses/u.test(req.url ?? "")) {
        state.asked.push(body);
        if (state.silent?.test(body)) {
          held.push(pass);
          return;
        }
      }
      pass();
    });
    const pass = () => {
      const port = (fake.address() as AddressInfo).port;
      const headers = { ...req.headers, host: `127.0.0.1:${port}` };
      const up = httpRequest(
        { host: "127.0.0.1", port, path: req.url, method: req.method, headers },
        (from) => {
          res.writeHead(from.statusCode ?? 502, from.headers);
          from.pipe(res);
        },
      );
      up.on("error", () => res.destroy());
      up.end(Buffer.concat(chunks));
    };
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  /** Answers now what it held back. */
  const answer = () => {
    for (const pass of held.splice(0)) pass();
  };
  return { state, answer, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export const call = (kind: Kind, cmd: string, extra: object = {}) =>
  kind === "claude"
    ? `[[call Bash ${JSON.stringify({ command: cmd, ...extra })}]]`
    : `[[call exec_command ${JSON.stringify({ cmd })}]]`;
export const stay = (word: string) => `while :; do sleep 1; done # ${word}`;
/** Ignores every polite signal. */
export const stubborn = (word: string) => `trap '' TERM INT HUP; while :; do sleep 1; done # ${word}`;
/** Detached for good, in a program whose environment the system shows. Only the detached one has the whole word. */
export const server = (word: string) =>
  `node -e 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1e3)","${word.slice(0, 9)}"+"${word.slice(9)}"],{detached:true,stdio:"ignore"}).unref()'`;
