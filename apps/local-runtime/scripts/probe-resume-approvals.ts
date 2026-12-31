// ADR-0200: a session keeps its conversation when its process is lost, so nothing that was allowed may come back with
// it. This drives the REAL CLIs through the real adapters and reads what they ask. Manual tool, never run in CI.
//
//   npx tsx scripts/probe-resume-approvals.ts --codex <codex 0.172.0> --claude <claude 2.1.332>
//
// Offline (07.13-25, PD-29): temp homes, the repo's fake model on loopback as the only provider, no login and no key.
// For each CLI: a command is allowed "for this session", then the same command is asked for again in the same process,
// and once more in a new process that resumes the conversation. Every time a person must be asked. For Claude Code the
// project also holds the file where its own "don't ask again" is saved; the adapter must not load it. At the end, no
// file of the CLI's own may hold a saved permission.
//
// It also resumes a conversation that the CLI never saved (a first turn cut at once): the adapter must start a new one,
// say so before the session is ready, run a turn in it, and leave it resumable. A saved one is never replaced.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { PINNED_RUNTIME_VERSIONS, type SessionEvent } from "@ocw/contracts";

import { ClaudeCodeRuntime, type QueryFn } from "../src/claude/claude-runtime.js";

import { type AppServerProcess, CodexRuntime } from "../src/codex/codex-runtime.js";
import { makeOfflineDirs, type OfflineEnv, offlineRecorderEnv } from "../src/fixtures/offline-env.js";
import type { AgentRuntime } from "../src/runtime.js";

const TURN_MS = 60_000;
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

interface Probe {
  id: "claude-code" | "codex";
  bin: string;
  runtime: () => AgentRuntime;
  call: string;
}

/** One turn: every request is answered with `decision`; returns the tools that were asked about. */
async function turn(runtime: AgentRuntime, events: SessionEvent[], n: number, text: string) {
  const from = events.length;
  await runtime.prompt("probe", { promptId: `00000000-0000-4000-8000-00000000000${n}`, text });
  const until = Date.now() + TURN_MS;
  const asked: string[] = [];
  for (let i = from; ; ) {
    const event = events[i];
    if (!event) {
      if (Date.now() > until) throw new Error("the turn did not end in time");
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    i += 1;
    if (event.type === "approval.requested") {
      asked.push(event.tool);
      runtime.resolveApproval("probe", event.approvalId, "session");
    }
    if (event.type === "prompt.completed") return asked;
    if (event.type === "session.state" && event.status === "failed") throw new Error("the session failed");
  }
}

/** Files below `dir` whose text looks like a saved permission. */
async function savedPermissions(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !/\.(json|toml|rules)$/.test(entry.name)) continue;
    if (/prefix_rule|"allow"\s*:\s*\[\s*"|trust_level/.test(await readFile(path, "utf8")))
      found.push(entry.name);
  }
  return found;
}

async function run(probe: Probe, env: OfflineEnv, cwd: string) {
  const version = execFileSync(probe.bin, ["--version"], { env, encoding: "utf8" }).trim();
  const pinned = PINNED_RUNTIME_VERSIONS[probe.id].cli;
  const events: SessionEvent[] = [];
  const first = probe.runtime();
  await first.start({ sessionId: "probe", cwd, permissionMode: "default" }, (e) => events.push(e));
  const allowed = await turn(first, events, 1, probe.call);
  const same = await turn(first, events, 2, probe.call);
  await first.stop("probe");
  const started = events.findLast((e) => e.type === "session.started" && e.runtimeSessionId);
  const threadId = started?.type === "session.started" ? started.runtimeSessionId : undefined;
  if (!threadId) throw new Error("no conversation id");

  const after: SessionEvent[] = [];
  const second = probe.runtime();
  await second.start(
    { sessionId: "probe", cwd, permissionMode: "default", resumeRuntimeSessionId: threadId },
    (e) => after.push(e),
  );
  const resumed = await turn(second, after, 3, probe.call);
  await second.stop("probe");
  const again = after.findLast((e) => e.type === "session.started" && e.runtimeSessionId);
  const kept = again?.type === "session.started" && again.runtimeSessionId === threadId;
  const saved = await savedPermissions(
    env[probe.id === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] as string,
  );
  const ok =
    version.includes(pinned) && kept && !saved.length && [allowed, same, resumed].every((a) => a.length);
  console.log(
    JSON.stringify({
      cli: probe.id,
      version,
      pinned,
      sameConversation: kept,
      allowed,
      same,
      resumed,
      saved,
      ok,
    }),
  );
  return ok;
}

async function missing(probe: Probe, cwd: string) {
  const start = async (id: string, n: number) => {
    const events: SessionEvent[] = [];
    const runtime = probe.runtime();
    await runtime.start(
      { sessionId: "probe", cwd, permissionMode: "default", resumeRuntimeSessionId: id },
      (e) => events.push(e),
    );
    const before = events.map((e) => e.type);
    await turn(runtime, events, n, "hello");
    await runtime.stop("probe");
    const ids = events.flatMap((e) => (e.type === "session.started" ? [e.runtimeSessionId] : []));
    return { before, ids, failed: events.some((e) => e.type === "session.error") };
  };
  const never = randomUUID();
  const fresh = await start(never, 4);
  const id = fresh.ids[0];
  if (!id) throw new Error("no conversation id");
  const again = await start(id, 5);
  const ok =
    fresh.before[0] === "session.started" &&
    !fresh.failed &&
    !again.failed &&
    fresh.ids.every((i) => i === id && i !== never) &&
    again.ids.every((i) => i === id);
  console.log(JSON.stringify({ cli: probe.id, neverSaved: true, before: fresh.before, ok }));
  return ok;
}

/** A conversation saved under another folder (the project moved) is resumed there, never replaced. */
async function savedElsewhere(probe: Probe, cwd: string, other: string) {
  const open = async (dir: string, resume?: string) => {
    const events: SessionEvent[] = [];
    const runtime = probe.runtime();
    await runtime.start(
      {
        sessionId: "probe",
        cwd: dir,
        permissionMode: "default",
        ...(resume ? { resumeRuntimeSessionId: resume } : {}),
      },
      (e) => events.push(e),
    );
    return { events, runtime };
  };
  const ids = (events: SessionEvent[]) =>
    events.flatMap((e) => (e.type === "session.started" && e.runtimeSessionId ? [e.runtimeSessionId] : []));
  const first = await open(cwd);
  await turn(first.runtime, first.events, 6, "hello");
  await first.runtime.stop("probe");
  const id = ids(first.events)[0];
  if (!id) throw new Error("no conversation id");
  const moved = await open(other, id);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await moved.runtime.stop("probe");
  const ok = ids(moved.events).every((i) => i === id);
  console.log(JSON.stringify({ cli: probe.id, savedElsewhere: true, newConversation: !ok, ok }));
  return ok;
}

const tmp = await realpath(await mkdtemp(join(tmpdir(), "ocw-probe-resume-")));
// The fake numbers its answers only while it captures requests. With one id for all of them the CLI joins two turns.
process.env.FAKE_MODEL_CAPTURE_DIR = join(tmp, "requests");
const { createFakeModelServer } = await import("../../../infra/fake-model/server.mjs");
const fake = createFakeModelServer({});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
let ok = true;
try {
  const env = offlineRecorderEnv({ env: process.env, tmp, fakeUrl: origin });
  makeOfflineDirs(env);
  // The adapter reads what is saved where its CLI saves it.
  process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
  const cwd = join(tmp, "repo");
  const other = join(tmp, "moved");
  await mkdir(join(cwd, ".claude"), { recursive: true });
  await mkdir(other);
  execFileSync("git", ["init", "-q"], { cwd, env });
  // Where Claude Code saves its own "yes, and don't ask again" for a project.
  await writeFile(
    join(cwd, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { allow: ["Bash", "Bash(touch:*)"] } }),
  );
  const claude = arg("claude");
  const codex = arg("codex");
  const queryFn: QueryFn = (params) =>
    query({ ...params, options: { ...params.options, env, model: "fake-model" } }) as ReturnType<QueryFn>;
  const overrides = [
    'model_provider="ocw_fake"',
    'model_providers.ocw_fake.name="OCW fake"',
    `model_providers.ocw_fake.base_url="${origin}/v1"`,
    'model_providers.ocw_fake.wire_api="responses"',
    'model_providers.ocw_fake.env_key="OCW_FAKE_MODEL_KEY"',
    'model="fake-model"',
    "features.plugins=false",
    "features.remote_plugin=false",
    "features.apps=false",
  ].flatMap((o) => ["-c", o]);
  const probes: Probe[] = [];
  if (claude)
    probes.push({
      id: "claude-code",
      bin: claude,
      runtime: () => new ClaudeCodeRuntime({ claudePath: claude, queryFn }),
      call: 'Do it. [[call Bash {"command":"touch note.txt"}]]',
    });
  if (codex)
    probes.push({
      id: "codex",
      bin: codex,
      runtime: () =>
        new CodexRuntime({
          codexPath: codex,
          spawnAppServer: ({ cwd: dir, args }) =>
            spawn(codex, [...(args ?? ["app-server"]), ...overrides], {
              cwd: dir,
              env,
              stdio: ["pipe", "pipe", "pipe"],
            }) as unknown as AppServerProcess,
        }),
      call: 'Do it. [[call exec_command {"cmd":"printf hi > note.txt"}]]',
    });
  if (!probes.length) throw new Error("pass --codex and/or --claude");
  for (const probe of probes) {
    ok = (await run(probe, env, cwd)) && ok;
    ok = (await missing(probe, cwd)) && ok;
    if (probe.id === "claude-code") ok = (await savedElsewhere(probe, cwd, other)) && ok;
  }
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await new Promise<void>((resolve) => fake.close(() => resolve()));
}
process.exit(ok ? 0 : 1);
