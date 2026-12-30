import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { AckFrame, CommandFrame } from "@ocw/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readerCheckout, reserveCheckout, withCheckoutAllocation } from "./checkout.js";
import { Daemon } from "./daemon.js";
import { FakeRuntime } from "./fake/fake-runtime.js";
import * as gitAdapter from "./git.js";
import { silentLogger } from "./logger.js";

let root: string;
let project: string;
let daemon: Daemon;
let runtime: FakeRuntime;

function git(...args: string[]) {
  return execFileSync(
    process.env.OCW_TEST_FOLDER_GIT ?? "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=workspace@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd: project,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  ).trim();
}

beforeEach(async () => {
  // Each peer acquires its own installation lease. Keep the nested runtime.sock
  // under Darwin's pathname limit even with a private temporary directory.
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-co-")));
  project = join(root, "project");
  mkdirSync(project);
  runtime = new FakeRuntime("claude-code", 0);
  daemon = await Daemon.create({
    home: join(root, "profile"),
    env: { CODEX_HOME: join(root, "codex") },
    runtimes: [runtime],
    controlSocket: false,
    logger: silentLogger,
  });
});

afterEach(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function start(path = project, sessionId = randomUUID()): Promise<CommandFrame> {
  const { localId } = await daemon.registry.add(path);
  return {
    type: "command",
    id: randomUUID(),
    kind: "session.start",
    sessionId,
    payload: { projectLocalId: localId, permissionMode: "plan" },
  };
}

async function dispatch(command: CommandFrame) {
  let receipt: AckFrame | undefined;
  await daemon.handleCommand(command, (ack) => {
    receipt = ack;
  });
  return receipt;
}

it("excludes a nested registration while the first adapter launch is suspended", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const nested = join(project, "sub");
  mkdirSync(nested);
  const first = await start();
  const second = await start(nested);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const launch = vi.spyOn(runtime, "start").mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
  });
  const original = dispatch(first);
  try {
    await entered.promise;
    const refusal = await dispatch(second);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(refusal).toEqual({ type: "ack", commandId: second.id, ok: false, error: "checkout_busy" });
  } finally {
    release.resolve();
    await original;
  }
});

// ADR-0111: a folder without Git is shared. Any number of sessions run in it at once.
it("admits concurrent sessions in one folder without Git, its alias and a nested folder", async () => {
  const alias = join(root, "alias");
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const nested = join(project, "nested");
  mkdirSync(nested);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = runtime.start.bind(runtime);
  const launch = vi.spyOn(runtime, "start").mockImplementationOnce(async (options, sink) => {
    entered.resolve();
    await release.promise;
    return original(options, sink);
  });
  const first = dispatch(await start());
  try {
    await entered.promise;
    for (const path of [project, project, alias, nested])
      expect(await dispatch(await start(path))).toMatchObject({ ok: true });
  } finally {
    release.resolve();
  }
  expect(await first).toMatchObject({ ok: true });
  expect(launch).toHaveBeenCalledTimes(5);
  const lease = await reserveCheckout(project);
  try {
    expect(lease.revision).toEqual({ kind: "non_git" });
    await lease.assertCurrent();
  } finally {
    await lease.release();
  }
});

it("keeps a shared folder's sessions when Git is set up in it, and keeps Git writers exclusive", async () => {
  const shared = await reserveCheckout(project);
  const other = await reserveCheckout(project);
  try {
    git("init", "-q", "-b", "main");
    await shared.assertCurrent();
    await other.assertCurrent();
    // The folder is a repository now. A Git writer waits for every session that shared it.
    await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await shared.release();
    await other.release();
  }
  const writer = await reserveCheckout(project);
  try {
    expect(writer.revision).toEqual({ kind: "unborn" });
    await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await writer.release();
  }
});

it("keeps a repository nested in a shared folder exclusive of that folder's sessions", async () => {
  const repo = join(project, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const shared = await reserveCheckout(project);
  try {
    await expect(reserveCheckout(repo)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await shared.release();
  }
  const writer = await reserveCheckout(repo);
  try {
    await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await writer.release();
  }
});

it("excludes a physical directory alias and overlapping projects in a repository while allowing a sibling", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const alias = join(root, "alias");
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const nested = join(project, "nested");
  const sibling = join(root, "sibling");
  mkdirSync(nested);
  mkdirSync(sibling);
  expect(await dispatch(await start())).toMatchObject({ ok: true });
  for (const path of [alias, nested]) {
    expect(await dispatch(await start(path))).toMatchObject({ ok: false, error: "checkout_busy" });
  }
  expect(await dispatch(await start(sibling))).toMatchObject({ ok: true });
});

it("keeps a partial launch reserved until adapter cleanup has completed", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const first = await start();
  const second = await start();
  const cleanup = Promise.withResolvers<void>();
  const stop = vi.spyOn(runtime, "stop").mockImplementationOnce(async () => cleanup.promise);
  vi.spyOn(runtime, "start").mockRejectedValueOnce(new Error("launch failed"));
  const failed = dispatch(first);
  try {
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(await dispatch(second)).toMatchObject({ ok: false, error: "checkout_busy" });
  } finally {
    cleanup.resolve();
    await failed;
  }
  expect(await dispatch(await start())).toMatchObject({ ok: true });
});

it("admits a plain folder whose .git holds only a sandbox's placeholders as a folder without Git", async () => {
  // Claude Code's sandbox mounts empty placeholders over protected Git paths, leaving `.git/hooks` and
  // `.git/config` behind in a folder that never had a repository. Git itself does not see a repository here.
  mkdirSync(join(project, ".git", "hooks"), { recursive: true });
  writeFileSync(join(project, ".git", "config"), "");
  writeFileSync(join(project, ".git", "config.worktree"), "");
  const first = await reserveCheckout(project);
  const second = await reserveCheckout(project);
  try {
    expect(first.revision).toEqual({ kind: "non_git" });
    expect(second.revision).toEqual({ kind: "non_git" });
  } finally {
    await first.release();
    await second.release();
  }
  // With HEAD it is Git's to judge: a repository whose objects and refs are not where we look still fails closed.
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_unavailable$/);
});

it("pins the original revision on admission, including separate unborn and plain states", async () => {
  const plain = await reserveCheckout(project);
  expect(plain.revision).toEqual({ kind: "non_git" });
  await plain.release();
  git("init", "-q", "-b", "main");
  const unborn = await reserveCheckout(project);
  expect(unborn.revision).toEqual({ kind: "unborn" });
  await unborn.release();
  git("commit", "--allow-empty", "-qm", "base");
  const sha = git("rev-parse", "HEAD");
  const first = await reserveCheckout(project);
  try {
    git("commit", "--allow-empty", "-qm", "later");
    expect(first.revision).toEqual({ kind: "commit", sha });
    await unborn.release();
    await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await first.release();
  }
});

it("keeps a renamed checkout exclusive and refuses writes through a substituted registration", async () => {
  git("init", "-q", "-b", "main");
  const original = await reserveCheckout(project);
  const moved = join(root, "moved");
  try {
    renameSync(project, moved);
    mkdirSync(project);
    await expect(original.assertCurrent()).rejects.toThrow(/^checkout_unavailable$/);
    await expect(reserveCheckout(moved)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    await original.release();
  }
  writeFileSync(join(project, ".git"), "invalid");
  await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_unavailable$/);
});

it("keeps separate working trees independent even when Git shares their metadata", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const other = join(project, "isolated");
  git("worktree", "add", "--detach", "-q", other);
  expect(await dispatch(await start())).toMatchObject({ ok: true });
  expect(await dispatch(await start(other))).toMatchObject({ ok: true });
  expect(await dispatch(await start(other))).toMatchObject({ ok: false, error: "checkout_busy" });
});

it("serializes only the repository metadata allocation while a writer owns the parent", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const writer = await reserveCheckout(project);
  const common = join(project, ".git");
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const order: string[] = [];
  try {
    const first = withCheckoutAllocation(common, async (check) => {
      order.push("first");
      entered.resolve();
      await proceed.promise;
      await check();
      order.push("released");
    });
    await entered.promise;
    const second = withCheckoutAllocation(common, async (check) => {
      await check();
      order.push("second");
    });
    await writer.assertCurrent();
    expect(order).toEqual(["first"]);
    proceed.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "released", "second"]);
    await writer.assertCurrent();
  } finally {
    proceed.resolve();
    await writer.release();
  }
});

it("leases two explicitly selected sibling trees with colliding prefixes before either adapter starts", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const first = await start(project, "0190f3c2-aaaa-4bbb-8ccc-123456789abc");
  const second = { ...first, id: randomUUID(), sessionId: "0190f3c2-aaaa-4bbb-8ccc-123456789abd" };
  const original = runtime.start.bind(runtime);
  const launch = vi.spyOn(runtime, "start").mockImplementation(async (options, sink) => {
    await expect(reserveCheckout(options.cwd)).rejects.toThrow("checkout_busy");
    return original(options, sink);
  });
  const cwds: string[] = [];
  for (const cmd of [first, second]) {
    cmd.payload = { ...(cmd.payload as Record<string, unknown>), worktree: true };
  }
  const replies = await Promise.all([dispatch(first), dispatch(second)]);
  expect(replies).toMatchObject([{ ok: true }, { ok: true }]);
  for (const [options] of launch.mock.calls) {
    cwds.push(options.cwd);
    expect(options.cwd).toBe(join(project, ".ocw-worktrees", options.sessionId));
  }
  expect(new Set(cwds).size).toBe(2);
  const parent = await reserveCheckout(project);
  await parent.release();
});

it("revalidates the selected commit under the writer lease before any adapter launch", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const cmd = await start();
  const allocate = gitAdapter.ensureSessionWorktree;
  const changed = vi.spyOn(gitAdapter, "ensureSessionWorktree").mockImplementationOnce(async (...args) => {
    const copy = await allocate(...args);
    git("-C", copy.path, "commit", "--allow-empty", "-qm", "intervening change");
    return copy;
  });
  const launch = vi.spyOn(runtime, "start");
  try {
    const reply = await dispatch({
      ...cmd,
      payload: { ...(cmd.payload as Record<string, unknown>), worktree: true },
    });
    expect(changed).toHaveBeenCalledOnce();
    expect(reply).toMatchObject({ ok: false, error: "checkout_unavailable" });
    expect(launch).not.toHaveBeenCalled();
    const path = join(project, ".ocw-worktrees", cmd.sessionId);
    expect(git("-C", path, "log", "-1", "--format=%s")).toBe("intervening change");
    const lease = await reserveCheckout(path);
    await lease.release();
  } finally {
    changed.mockRestore();
  }
});

it("cannot launch a stale delivery after allocation awaits the original owner", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const cmd = await start();
  const allocate = gitAdapter.ensureSessionWorktree;
  let live = true;
  const changed = vi.spyOn(gitAdapter, "ensureSessionWorktree").mockImplementationOnce(async (...args) => {
    const copy = await allocate(...args);
    live = false;
    return copy;
  });
  const launch = vi.spyOn(runtime, "start");
  const reply = vi.fn();
  try {
    await daemon.handleCommand(
      { ...cmd, payload: { ...(cmd.payload as Record<string, unknown>), worktree: true } },
      reply,
      () => live,
    );
    expect(changed).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    const lease = await reserveCheckout(join(project, ".ocw-worktrees", cmd.sessionId));
    await lease.release();
  } finally {
    changed.mockRestore();
  }
});

it.each(["pending", "finished", "adapter"])(
  "redelivers an interrupted copy start with one writer (%s)",
  async (timing) => {
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "base");
    const original = await start();
    const cmd = {
      ...original,
      payload: { ...(original.payload as object), worktree: true, checkout: 1 },
    };
    const welcome = {
      type: "welcome" as const,
      deviceId: randomUUID(),
      organizationId: randomUUID(),
      checkout: 1 as const,
    };
    // Reproduce two negotiated deliveries through the in-process fixture, with no network connection.
    daemon["onServerFrame"](welcome);
    let live = true;
    const current = () => live;
    daemon["checkoutOffers"].set(cmd, current);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const allocate = gitAdapter.ensureSessionWorktree;
    const path = join(project, ".ocw-worktrees", cmd.sessionId);
    const pause = async () => {
      live = false;
      entered.resolve();
      await proceed.promise;
    };
    const select = vi.spyOn(gitAdapter, "ensureSessionWorktree");
    const startRuntime = runtime.start.bind(runtime);
    const launch = vi.spyOn(runtime, "start");
    if (timing === "adapter") {
      launch.mockImplementationOnce(async (...args) => {
        await startRuntime(...args);
        await pause();
      });
    } else {
      select.mockImplementationOnce(async (...args) => {
        const copy = await allocate(...args);
        await pause();
        return copy;
      });
    }
    const stale = vi.fn();
    const reply = vi.fn();
    const first = daemon.handleCommand(cmd, stale, current);
    try {
      await Promise.race([entered.promise, first]);
      expect(live).toBe(false);
      expect(launch).toHaveBeenCalledTimes(timing === "adapter" ? 1 : 0);
      writeFileSync(join(path, "notes"), "unfinished");
      if (timing === "finished") {
        proceed.resolve();
        await first;
      }
      daemon["onServerFrame"](welcome);
      const next = structuredClone(cmd);
      const fresh = () => true;
      daemon["checkoutOffers"].set(next, fresh);
      const redelivery = daemon.handleCommand(next, reply, fresh);
      proceed.resolve();
      await Promise.all([first, redelivery]);
      expect(stale).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledExactlyOnceWith({ type: "ack", commandId: cmd.id, ok: true });
      expect(select).toHaveBeenCalledTimes(timing === "adapter" ? 1 : 2);
      expect(launch).toHaveBeenCalledOnce();
      expect(launch.mock.calls[0]?.[0].cwd).toBe(path);
      expect(readFileSync(join(path, "notes"), "utf8")).toBe("unfinished");
      expect(git("worktree", "list", "--porcelain").split("branch refs/heads/ocw/")).toHaveLength(2);
      await expect(reserveCheckout(path)).rejects.toThrow("checkout_busy");
    } finally {
      proceed.resolve();
      await first;
      select.mockRestore();
      launch.mockRestore();
    }
  },
  15_000,
);

it("refuses a planted session target before the adapter can run", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const cmd = await start();
  const target = join(project, ".ocw-worktrees", cmd.sessionId);
  mkdirSync(join(target, ".git"), { recursive: true });
  writeFileSync(join(target, "keep"), "user content");
  const launch = vi.spyOn(runtime, "start");
  const reply = await dispatch({
    ...cmd,
    payload: { ...(cmd.payload as Record<string, unknown>), worktree: true },
  });
  expect(reply).toMatchObject({ ok: false, error: "checkout_unavailable" });
  expect(launch).not.toHaveBeenCalled();
  expect(readFileSync(join(target, "keep"), "utf8")).toBe("user content");
});

it("refuses a substituted directory before its first adapter effect", async () => {
  const command = await start();
  const target = join(root, "other");
  renameSync(project, join(root, "moved"));
  mkdirSync(target);
  symlinkSync(target, project, process.platform === "win32" ? "junction" : "dir");
  const launch = vi.spyOn(runtime, "start");
  expect(await dispatch(command)).toMatchObject({ ok: false, error: "checkout_unavailable" });
  expect(launch).not.toHaveBeenCalled();
});

it("rechecks registration after asynchronous checkout selection", async () => {
  const command = await start();
  const read = daemon.registry.get.bind(daemon.registry);
  const selected = Promise.withResolvers<string>();
  vi.spyOn(daemon.registry, "get").mockImplementationOnce((id) => {
    selected.resolve(id);
    return read(id);
  });
  const launch = vi.spyOn(runtime, "start");
  const pending = dispatch(command);
  await daemon.registry.remove(await selected.promise);
  expect(await pending).toMatchObject({ ok: false, error: "checkout_unavailable" });
  expect(launch).not.toHaveBeenCalled();
});

it("keeps a live Git root exclusive if a nested registration loses its Git marker", async () => {
  git("init", "-q", "-b", "main");
  const nested = join(project, "sub");
  mkdirSync(nested);
  const first = await start();
  const second = await start(nested);
  expect(await dispatch(first)).toMatchObject({ ok: true });
  renameSync(join(project, ".git"), join(root, "metadata"));
  expect(await dispatch(second)).toMatchObject({ ok: false, error: "checkout_busy" });
});

it("ignores terminal events from a retired adapter generation", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const first = await start();
  const launch = vi.spyOn(runtime, "start");
  expect(await dispatch(first)).toMatchObject({ ok: true });
  const old = launch.mock.calls[0]![1];
  expect(
    await dispatch({
      type: "command",
      id: randomUUID(),
      sessionId: first.sessionId,
      kind: "session.stop",
      payload: {},
    }),
  ).toMatchObject({ ok: true });
  expect(await dispatch({ ...first, id: randomUUID() })).toMatchObject({ ok: true });
  old({ type: "session.state", status: "completed" });
  expect(await dispatch(await start())).toMatchObject({ ok: false, error: "checkout_busy" });
});

// Each contender loads the real daemon in a separate process and profile. A barrier
// keeps the winner alive until the losing peer has reported its fixed refusal.
const contenderProgram = `
import {appendFileSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {Daemon,FakeRuntime} from "./src/index.ts";
const profile=process.env.OCW_HOME;
let effects=0;
class Probe extends FakeRuntime{
  async start(options,sink){
    appendFileSync(join(options.cwd,"launch-marker"),"1");
    effects++;
    return super.start(options,sink);
  }
}
const daemon=await Daemon.create({home:profile,env:{CODEX_HOME:join(profile,"codex")},runtimes:[new Probe("claude-code",0)],controlSocket:false,logger:{info(){},debug(){},warn(){},error(){}}});
const {localId}=await daemon.registry.add(process.env.OCW_FIXTURE_DIR);
process.on("message",async message=>{
 if(message==="stop"){await daemon.stop();process.disconnect();return;}
 const command={type:"command",kind:"session.start",id:randomUUID(),sessionId:randomUUID(),payload:{projectLocalId:localId,permissionMode:"plan"}};
 await daemon.handleCommand(command,ack=>process.send({ok:ack.ok,error:ack.error,effects}));
});
process.send("ready");
`;

function contender(cwd: string) {
  const home = mkdtempSync(join(root, "p-"));
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", contenderProgram],
    {
      cwd: join(import.meta.dirname, ".."),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        OCW_HOME: join(home, "profile"),
        OCW_FIXTURE_DIR: cwd,
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const next = () =>
    new Promise<unknown>((resolve, reject) => {
      const failed = () => reject(new Error("Checkout peer exited before reporting"));
      child.once("exit", failed);
      child.once("message", (value) => {
        child.off("exit", failed);
        resolve(value);
      });
    });
  const done = new Promise<void>((r) => child.once("exit", () => r()));
  const ready = next();
  return {
    ready,
    async launch() {
      const result = next();
      child.send("launch");
      return (await result) as { ok: boolean; error?: string; effects: number };
    },
    async close() {
      if (child.connected) child.send("stop");
      const timeout = setTimeout(() => child.kill(), 5000);
      try {
        await done;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

it.each(["nested", "alias"])(
  "excludes a second process for an overlapping %s checkout in a repository",
  async (kind) => {
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "base");
    const nested = kind === "alias" ? join(root, "link") : join(project, "inside");
    if (kind === "alias") symlinkSync(project, nested, process.platform === "win32" ? "junction" : "dir");
    else mkdirSync(nested);
    const peers = [contender(project), contender(nested)];
    try {
      expect(await Promise.all(peers.map((p) => p.ready))).toEqual(["ready", "ready"]);
      const outcomes = await Promise.all(peers.map((p) => p.launch()));
      const writes = (kind === "alias" ? [project] : [project, nested])
        .map((path) => join(path, "launch-marker"))
        .filter(existsSync)
        .map((path) => readFileSync(path, "utf8"))
        .join("");
      expect({ writes, launches: outcomes.reduce((n, o) => n + o.effects, 0) }).toEqual({
        writes: "1",
        launches: 1,
      });
      const loser = outcomes.findIndex((o) => !o.ok);
      expect(outcomes[loser]).toMatchObject({ error: "checkout_busy", effects: 0 });
      await peers[1 - loser]!.close();
      expect(await peers[loser]!.launch()).toMatchObject({ ok: true, effects: 1 });
    } finally {
      await Promise.all(peers.map((p) => p.close()));
    }
  },
  30_000,
);

// ADR-0111: other daemons on this machine share a folder without Git too.
it("admits a second process in the same folder without Git", async () => {
  const peers = [contender(project), contender(project)];
  try {
    expect(await Promise.all(peers.map((p) => p.ready))).toEqual(["ready", "ready"]);
    const outcomes = await Promise.all(peers.map((p) => p.launch()));
    expect(outcomes).toMatchObject([
      { ok: true, effects: 1 },
      { ok: true, effects: 1 },
    ]);
    expect(readFileSync(join(project, "launch-marker"), "utf8")).toBe("11");
  } finally {
    await Promise.all(peers.map((p) => p.close()));
  }
}, 30_000);

it("uses physical identity for the actual volume's case behavior", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const other = join(root, "PROJECT");
  const aliased = existsSync(other);
  if (!aliased) mkdirSync(other);
  const first = contender(project);
  const second = contender(other);
  try {
    expect(await Promise.all([first.ready, second.ready])).toEqual(["ready", "ready"]);
    expect(await first.launch()).toMatchObject({ ok: true, effects: 1 });
    expect(await second.launch()).toMatchObject(
      aliased ? { ok: false, error: "checkout_busy", effects: 0 } : { ok: true, effects: 1 },
    );
    expect(readFileSync(join(project, "launch-marker"), "utf8")).toBe("1");
    expect(readFileSync(join(other, "launch-marker"), "utf8")).toBe("1");
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 30000);

// The disposable holder has no adapter descendants. Remove only this test's
// exact, pinned record after its process has exited and the refusal is observed.
it("refuses an unresolved native owner after the guard is killed", async () => {
  git("init", "-q", "-b", "main");
  const directory = join(root, "native");
  const metadata = JSON.parse(
    execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/build-checkout.mjs"), directory], {
      encoding: "utf8",
    }),
  );
  const nonce = randomUUID().replaceAll("-", "");
  const base =
    process.platform === "win32"
      ? join(process.env.LOCALAPPDATA!, "ocw-checkout-v1")
      : join(process.platform === "darwin" ? "/private/tmp" : "/tmp", `ocw-checkout-v1-${process.getuid!()}`);
  const existed = existsSync(base);
  const record = join(base, `lease-${nonce}`);
  expect(existsSync(record)).toBe(false);
  const held = spawn(join(directory, metadata.basename), [], { stdio: ["pipe", "pipe", "ignore"] });
  const stopped = once(held, "close");
  const stat = lstatSync(project, { bigint: true });
  const key = `${stat.dev}:${stat.ino}`;
  held.stdin.write([project, key, key, "G", nonce, ""].join("\0"));
  const [hello] = await once(held.stdout, "data");
  expect(String(hello).startsWith("OCW_CHECKOUT_V1:")).toBe(true);
  held.stdin.write("A");
  expect(String((await once(held.stdout, "data"))[0]).trim()).toBe("Y");
  const before = lstatSync(record, { bigint: true });
  const owner = lstatSync(base, { bigint: true });
  expect(owner.isDirectory()).toBe(true);
  if (process.platform !== "win32") {
    expect(owner.mode & 0o7777n).toBe(0o700n);
    expect(before.mode & 0o7777n).toBe(0o600n);
    expect(owner.uid).toBe(BigInt(process.getuid!()));
    expect(before.uid).toBe(owner.uid);
  }
  const bytes = readFileSync(record);
  expect(bytes.includes(Buffer.from(nonce))).toBe(true);
  held.kill("SIGKILL");
  await stopped;
  try {
    await expect(reserveCheckout(project)).rejects.toThrow(/^checkout_busy$/);
  } finally {
    const after = lstatSync(record, { bigint: true });
    expect(after.isFile() && after.nlink === 1n && before.ino === after.ino && before.dev === after.dev).toBe(
      true,
    );
    expect(readFileSync(record).equals(bytes)).toBe(true);
    unlinkSync(record);
  }
  const next = await reserveCheckout(project);
  await next.release();
  // A pre-existing directory is never ours to remove, even if empty.
  expect(existsSync(base)).toBe(true);
  const same = lstatSync(base, { bigint: true });
  expect(
    same.ino === owner.ino && same.dev === owner.dev && same.uid === owner.uid && same.isDirectory(),
  ).toBe(true);
  if (!existed) {
    try {
      rmdirSync(base);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    }
  }
}, 30_000);

// ADR-0186: an investigation neither waits for the session that writes a repository nor makes one wait.
it("reads a repository while another session writes it, and blocks nobody", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const writer = await reserveCheckout(project);
  const reader = await readerCheckout(project);
  await reader.assertCurrent();
  await expect(reader.withWrite(async () => undefined)).rejects.toThrow();
  await writer.assertCurrent();
  await writer.release();
  const next = await reserveCheckout(project);
  await next.release();
  await reader.release();
  await expect(reader.assertCurrent()).rejects.toThrow();
});

it("starts a session that only reads beside a writer, with nothing to act with", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  expect(await dispatch(await start())).toMatchObject({ ok: true });
  const launch = vi.spyOn(runtime, "start");
  const command = await start();
  const grant = { enabled: true };
  command.payload = {
    ...(command.payload as Record<string, unknown>),
    readOnly: true,
    personalSetup: true,
    sessionTools: grant,
  };
  expect(await dispatch(command)).toMatchObject({ ok: true });
  const options = launch.mock.calls[0]?.[0];
  expect(options).toMatchObject({ readOnly: true, permissionMode: "plan" });
  for (const key of ["browser", "sessionTools", "workspaceMcp", "connectors", "skills", "personalSetup"])
    expect(options).not.toHaveProperty(key);
});

it("refuses a session that only reads in any mode but plan", async () => {
  const launch = vi.spyOn(runtime, "start");
  const command = await start();
  command.payload = {
    ...(command.payload as Record<string, unknown>),
    readOnly: true,
    permissionMode: "acceptEdits",
  };
  expect(await dispatch(command)).toMatchObject({ ok: false });
  expect(launch).not.toHaveBeenCalled();
});
