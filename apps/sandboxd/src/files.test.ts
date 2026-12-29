import { createHash } from "node:crypto";
import { SANDBOX_LIMITS, SandboxFileList } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { createFiles, OCW_FILES } from "./files";
import { createSandboxes, type RunOptions, type RunResult, type WorkspaceHandle } from "./sandboxes";
import { nameFor } from "./spec";
import { type ExecCall, FakeDocker } from "./testing/fake-docker";
import { testPolicy } from "./testing/policy";

const ORG = "0199f0a0-0000-7000-8000-00000000000a";
const AGENT = "0199f0a0-1111-7000-8000-00000000000b";
const NS = "ocw-unit";
const target = { orgId: ORG, agentId: AGENT };

/**
 * A tiny in-memory stand-in for `ocw-files` (infra/sandbox/sbx/ocw-files): same subcommands, outputs and exit codes,
 * so these tests prove sandboxd's parsing, caps and error mapping. The real helper is proven on real Docker by
 * `run-sandbox-smoke.sh --only files`.
 */
class MiniWorkspace {
  files = new Map<string, Buffer>();
  dirs = new Set<string>();
  /** Paths whose `realpath` resolves outside /workspace (a symlink to /etc/passwd, say). */
  escapes = new Set<string>();
  /** An image older than 07.25-04: `sha`, `mv` and `write … overwrite-if` are unknown commands (exit 2). */
  oldHelper = false;
  calls: { cmd: string[]; stdin?: Buffer }[] = [];

  run = async (_h: WorkspaceHandle, cmd: string[], opts: RunOptions = {}): Promise<RunResult> => {
    this.calls.push({ cmd, stdin: opts.stdin });
    const reply = this.exec(cmd, opts.stdin ?? Buffer.alloc(0));
    return { exitCode: reply.code, stdout: reply.out ?? Buffer.alloc(0), overflow: false };
  };

  private exec(cmd: string[], stdin: Buffer): { code: number; out?: Buffer } {
    expect(cmd[0]).toBe(OCW_FILES);
    const [, sub, path = "", a, b] = cmd;
    if (this.escapes.has(path)) return { code: 3 };
    const out = (s: string | Buffer) => ({ code: 0, out: Buffer.from(s) });
    const isNew = sub === "sha" || sub === "mv" || (sub === "write" && a === "overwrite-if");
    if (this.oldHelper && isNew) return { code: 2 };
    switch (sub) {
      case "sha": {
        if (this.dirs.has(path)) return { code: 6 };
        const f = this.files.get(path);
        return f ? out(sha256(f)) : { code: 4 };
      }
      case "mv": {
        const to = a ?? "";
        if (this.escapes.has(to)) return { code: 3 };
        const isDir = this.dirs.has(path);
        if (!isDir && !this.files.has(path)) return { code: 4 };
        if (to.startsWith(`${path}/`)) return { code: 3 };
        const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
        if (parent !== "" && !this.dirs.has(parent)) return { code: this.files.has(parent) ? 6 : 4 };
        if (this.files.has(to) || this.dirs.has(to)) return { code: 5 };
        const moved = (p: string) => (p === path ? to : `${to}/${p.slice(path.length + 1)}`);
        for (const [f, data] of [...this.files]) {
          if (f !== path && !f.startsWith(`${path}/`)) continue;
          this.files.delete(f);
          this.files.set(moved(f), data);
        }
        for (const d of [...this.dirs]) {
          if (d !== path && !d.startsWith(`${path}/`)) continue;
          this.dirs.delete(d);
          this.dirs.add(moved(d));
        }
        return out(to);
      }
      case "list": {
        if (path !== "" && !this.dirs.has(path)) return { code: this.files.has(path) ? 6 : 4 };
        const prefix = path === "" ? "" : `${path}/`;
        const recs: string[] = [];
        for (const d of this.dirs) {
          const rest = d.slice(prefix.length);
          if (d.startsWith(prefix) && rest && !rest.includes("/")) recs.push(`${rest}/d/0/1760500000.5`);
        }
        for (const [f, data] of this.files) {
          const rest = f.slice(prefix.length);
          if (f.startsWith(prefix) && !rest.includes("/")) recs.push(`${rest}/f/${data.length}/1760500000.5`);
        }
        const visible = recs.filter((r) => a === "1" || !r.startsWith("."));
        return out(`${visible.length}\0${visible.join("\0")}${visible.length ? "\0" : ""}`);
      }
      case "stat": {
        if (this.dirs.has(path)) return out("d/0/1760500000.5");
        const f = this.files.get(path);
        return f ? out(`f/${f.length}/1760500000.5`) : { code: 4 };
      }
      case "read": {
        const f = this.files.get(path);
        if (!f) return { code: this.dirs.has(path) ? 6 : 4 };
        const offset = Number(a);
        const limit = Number(b);
        return out(Buffer.concat([Buffer.from(`${f.length}\n`), f.subarray(offset, offset + limit)]));
      }
      case "cat": {
        const f = this.files.get(path);
        return f ? out(f) : { code: 4 };
      }
      case "write": {
        if (a === "overwrite-if") {
          const current = this.files.get(path);
          if (!current) return { code: this.dirs.has(path) ? 6 : 4 };
          if (sha256(current) !== b) return { code: 9 };
          this.files.set(path, stdin);
          return out(String(stdin.length));
        }
        if (this.dirs.has(path)) return { code: 6 };
        if (a === "create" && this.files.has(path)) return { code: 5 };
        const prev = a === "append" ? (this.files.get(path) ?? Buffer.alloc(0)) : Buffer.alloc(0);
        const next = Buffer.concat([prev, stdin]);
        this.files.set(path, next);
        return out(String(next.length));
      }
      case "rm": {
        if (this.files.delete(path)) return out("1");
        if (!this.dirs.has(path)) return { code: 4 };
        const inside = [...this.files.keys()].filter((p) => p.startsWith(`${path}/`));
        if (a !== "1" && inside.length > 0) return { code: 7 };
        for (const p of inside) this.files.delete(p);
        this.dirs.delete(path);
        return out(String(inside.length + 1));
      }
      default:
        return { code: 2 };
    }
  }
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function setup(ws = new MiniWorkspace()) {
  const room: { incoming: number[]; recorded: number[]; full: boolean } = {
    incoming: [],
    recorded: [],
    full: false,
  };
  const changed: string[] = [];
  /** What ran, in order: `room` (the quota check), `run:<subcommand>`, `lock` / `unlock` (the edit lock). */
  const log: string[] = [];
  const files = createFiles({
    sandboxes: {
      workspace: async () => ({ containerId: "c1", kind: "sbx" }),
      run: (h, cmd, opts) => {
        log.push(`run:${cmd[1]}`);
        return ws.run(h, cmd, opts);
      },
      async withFileLock(_t, fn) {
        log.push("lock");
        try {
          return await fn();
        } finally {
          log.push("unlock");
        }
      },
    },
    quota: {
      async assertRoom(_t, incoming) {
        log.push("room");
        room.incoming.push(incoming);
        if (room.full) {
          const { SandboxdFailure } = await import("./sandboxes");
          throw new SandboxdFailure("disk_full", 409, "the workspace is over its quota");
        }
        return 100;
      },
      afterWrite(_t, bytes) {
        room.recorded.push(bytes);
      },
      async afterChange(t) {
        changed.push(t.agentId);
      },
    },
  });
  return { ws, files, room, changed, log };
}

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err as { code: string; status: number };
  }
  throw new Error("expected a refusal");
}

describe("files: confinement to /workspace (D-04, Pitfalls 4-5, T-07.8-09-01)", () => {
  it("a path that realpath resolves outside /workspace → 422 invalid_path for every op", async () => {
    const { ws, files } = setup();
    ws.escapes.add("leak");
    const ops = [
      files.list({ target, path: "leak", hidden: true }),
      files.stat({ target, path: "leak" }),
      files.read({ target, path: "leak", offset: 0, limit: 10 }),
      files.write({ target, path: "leak", content: "x", encoding: "utf8", mode: "overwrite" }),
      files.remove({ target, path: "leak", recursive: false }),
      files.upload({ target, path: "leak", data: "eA==", overwrite: true }),
      files.download({ target, path: "leak" }),
    ];
    for (const op of ops) expect(await refusal(op)).toMatchObject({ code: "invalid_path", status: 422 });
  });

  it("passes the workspace-relative path as one argv item to ocw-files, never through a shell", async () => {
    const { ws, files } = setup();
    ws.files.set("a b;$(id).txt", Buffer.from("x"));
    await files.read({ target, path: "a b;$(id).txt", offset: 0, limit: 10 });
    expect(ws.calls[0]?.cmd).toEqual([OCW_FILES, "read", "a b;$(id).txt", "0", "10"]);
  });
});

describe("files: list", () => {
  it("caps at 500 entries, reports the rest in more, folders first then files by name", async () => {
    const { ws, files } = setup();
    for (let i = 0; i < 520; i++) ws.files.set(`f${String(i).padStart(3, "0")}.txt`, Buffer.from("x"));
    ws.dirs.add("zeta");
    ws.dirs.add("alpha");
    const list = await files.list({ target, path: "", hidden: true });
    expect(SandboxFileList.safeParse(list).success).toBe(true);
    expect(list.entries).toHaveLength(SANDBOX_LIMITS.listMaxEntries);
    expect(list.more).toBe(522 - 500);
    expect(list.entries.slice(0, 3).map((e) => [e.name, e.kind])).toEqual([
      ["alpha", "dir"],
      ["zeta", "dir"],
      ["f000.txt", "file"],
    ]);
    expect(list.entries[0]).toMatchObject({ path: "alpha", size: null, hidden: false });
    expect(list.entries[2]).toMatchObject({ path: "f000.txt", size: 1 });
    expect(list.entries[2]?.modifiedAt).toBe(new Date(1_760_500_000_500).toISOString());
  });

  it("lists a subfolder with full relative paths and marks dot files hidden", async () => {
    const { ws, files } = setup();
    ws.dirs.add("reports");
    ws.files.set("reports/q3.csv", Buffer.from("a,b\n"));
    ws.files.set("reports/.cache", Buffer.from(""));
    const list = await files.list({ target, path: "reports", hidden: true });
    expect(list.entries.map((e) => [e.path, e.hidden])).toEqual([
      ["reports/.cache", true],
      ["reports/q3.csv", false],
    ]);
    expect(ws.calls[0]?.cmd).toEqual([
      OCW_FILES,
      "list",
      "reports",
      "1",
      String(SANDBOX_LIMITS.listMaxEntries),
    ]);
  });

  it("a missing folder → 404 not_found; a file → 422 invalid_path", async () => {
    const { ws, files } = setup();
    ws.files.set("x.txt", Buffer.from("x"));
    expect(await refusal(files.list({ target, path: "nope", hidden: true }))).toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(await refusal(files.list({ target, path: "x.txt", hidden: true }))).toMatchObject({
      code: "invalid_path",
    });
  });
});

describe("files: read", () => {
  it("over readMaxBytes returns the first bytes with truncated and the whole size", async () => {
    const { ws, files } = setup();
    const big = Buffer.alloc(SANDBOX_LIMITS.readMaxBytes + 1000, "a");
    ws.files.set("big.txt", big);
    const res = await files.read({ target, path: "big.txt", offset: 0, limit: SANDBOX_LIMITS.readMaxBytes });
    expect(res).toMatchObject({ path: "big.txt", encoding: "utf8", size: big.length, truncated: true });
    expect(res.content.length).toBe(SANDBOX_LIMITS.readMaxBytes);
  });

  it("text is utf8; a range at the end is not truncated", async () => {
    const { ws, files } = setup();
    ws.files.set("t.txt", Buffer.from("héllo wörld"));
    const res = await files.read({ target, path: "t.txt", offset: 7, limit: 100 });
    expect(res).toMatchObject({ content: "wörld", encoding: "utf8", truncated: false, size: 13 });
  });

  it("a folder → 422 invalid_path; a missing file → 404 not_found", async () => {
    const { ws, files } = setup();
    ws.dirs.add("d");
    expect(await refusal(files.read({ target, path: "d", offset: 0, limit: 5 }))).toMatchObject({
      code: "invalid_path",
    });
    expect(await refusal(files.read({ target, path: "nope", offset: 0, limit: 5 }))).toMatchObject({
      code: "not_found",
    });
  });
});

describe("files: write, upload, download, delete", () => {
  it("write in create mode on an existing file → 409 exists", async () => {
    const { ws, files } = setup();
    ws.files.set("a.txt", Buffer.from("old"));
    expect(
      await refusal(files.write({ target, path: "a.txt", content: "new", encoding: "utf8", mode: "create" })),
    ).toMatchObject({ code: "exists", status: 409 });
    expect(ws.files.get("a.txt")?.toString()).toBe("old");
  });

  it("binary content round-trips as base64 (write → read → download)", async () => {
    const { files } = setup();
    const bytes = Buffer.from([0, 1, 2, 0xff, 0xfe, 0x80, 0x00, 0x7f]);
    const written = await files.write({
      target,
      path: "bin/x.dat",
      content: bytes.toString("base64"),
      encoding: "base64",
      mode: "overwrite",
    });
    expect(written).toEqual({ path: "bin/x.dat", size: bytes.length });
    const read = await files.read({ target, path: "bin/x.dat", offset: 0, limit: 100 });
    expect(read.encoding).toBe("base64");
    expect(Buffer.from(read.content, "base64").equals(bytes)).toBe(true);
    const down = await files.download({ target, path: "bin/x.dat" });
    expect(down).toMatchObject({ path: "bin/x.dat", name: "x.dat", size: bytes.length });
    expect(Buffer.from(down.data, "base64").equals(bytes)).toBe(true);
  });

  it("append mode adds to the file; the bytes travel on stdin, never in argv", async () => {
    const { ws, files } = setup();
    await files.write({ target, path: "log.txt", content: "one\n", encoding: "utf8", mode: "append" });
    const res = await files.write({
      target,
      path: "log.txt",
      content: "two\n",
      encoding: "utf8",
      mode: "append",
    });
    expect(res.size).toBe(8);
    expect(ws.files.get("log.txt")?.toString()).toBe("one\ntwo\n");
    for (const c of ws.calls) expect(c.cmd.join(" ")).not.toContain("two");
  });

  it("upload without overwrite on an existing file → 409 exists; with overwrite → replaced", async () => {
    const { ws, files } = setup();
    ws.files.set("up.bin", Buffer.from("old"));
    const data = Buffer.from("new bytes").toString("base64");
    expect(await refusal(files.upload({ target, path: "up.bin", data, overwrite: false }))).toMatchObject({
      code: "exists",
    });
    expect(await files.upload({ target, path: "up.bin", data, overwrite: true })).toEqual({
      path: "up.bin",
      size: 9,
    });
  });

  it("checks room for the decoded size before any byte is written; disk_full writes nothing", async () => {
    const { ws, files, room } = setup();
    const data = Buffer.alloc(3000, 7).toString("base64");
    await files.upload({ target, path: "a.bin", data, overwrite: false });
    expect(room.incoming).toEqual([3000]);
    expect(room.recorded).toEqual([3100]);
    room.full = true;
    const before = ws.calls.length;
    expect(await refusal(files.upload({ target, path: "b.bin", data, overwrite: false }))).toMatchObject({
      code: "disk_full",
      status: 409,
    });
    expect(
      await refusal(files.write({ target, path: "c.txt", content: "x", encoding: "utf8", mode: "create" })),
    ).toMatchObject({ code: "disk_full" });
    expect(ws.calls.slice(before).filter((c) => c.cmd[1] === "write")).toHaveLength(0);
    expect(ws.files.has("b.bin")).toBe(false);
  });

  it("refuses a write over writeMaxBytes with 413 too_large before the helper runs", async () => {
    const { ws, files } = setup();
    const content = Buffer.alloc(SANDBOX_LIMITS.writeMaxBytes + 1, 1).toString("base64");
    expect(
      await refusal(files.write({ target, path: "x", content, encoding: "base64", mode: "overwrite" })),
    ).toMatchObject({ code: "too_large", status: 413 });
    expect(ws.calls).toHaveLength(0);
  });

  it("download of a folder → invalid_path; of a file over uploadMaxBytes → 413 too_large", async () => {
    const { ws, files } = setup();
    ws.dirs.add("d");
    expect(await refusal(files.download({ target, path: "d" }))).toMatchObject({ code: "invalid_path" });
    ws.files.set("huge", Buffer.alloc(0));
    const real = ws.run;
    ws.run = async (h, cmd, opts) =>
      cmd[1] === "stat"
        ? {
            exitCode: 0,
            stdout: Buffer.from(`f/${SANDBOX_LIMITS.uploadMaxBytes + 1}/1760500000`),
            overflow: false,
          }
        : real(h, cmd, opts);
    const { files: files2 } = setup(ws);
    expect(await refusal(files2.download({ target, path: "huge" }))).toMatchObject({
      code: "too_large",
      status: 413,
    });
    expect(ws.calls.filter((c) => c.cmd[1] === "cat")).toHaveLength(0);
  });

  it("delete: a non-empty folder needs recursive (409 busy); recursive counts entries and re-measures", async () => {
    const { ws, files, changed } = setup();
    ws.dirs.add("reports");
    ws.files.set("reports/a", Buffer.from("1"));
    ws.files.set("reports/b", Buffer.from("2"));
    expect(await refusal(files.remove({ target, path: "reports", recursive: false }))).toMatchObject({
      code: "busy",
      status: 409,
    });
    expect(await files.remove({ target, path: "reports", recursive: true })).toEqual({
      path: "reports",
      deleted: 3,
    });
    expect(changed).toEqual([AGENT]);
    expect(await refusal(files.remove({ target, path: "reports", recursive: true }))).toMatchObject({
      code: "not_found",
    });
  });
});

describe("files through sandboxd's containers (D-01, D-04, D-09, T-07.8-09-02)", () => {
  function helperDocker() {
    const docker = new FakeDocker();
    const seen: ExecCall[] = [];
    docker.onExec = (call) => {
      seen.push(call);
      if (call.cmd[1] === "list") return { exitCode: 0, stdout: "1\0a.txt/f/3/1760500000\0" };
      if (call.cmd[1] === "write") return { exitCode: 0, stdout: String(call.stdin.length) };
      return { exitCode: 0 };
    };
    return { docker, seen };
  }

  it("runs ocw-files as 10001 in the running sbx, with bytes on stdin and no archive API call", async () => {
    const { docker, seen } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    await files.list({ target, path: "", hidden: true });
    await files.upload({
      target,
      path: "u.bin",
      data: Buffer.from("hello").toString("base64"),
      overwrite: false,
    });
    const sbx = docker.container(nameFor("sbx", NS, AGENT));
    expect(seen.map((c) => [c.containerId, c.user, c.cmd[0], c.cmd[1]])).toEqual([
      [sbx?.Id, "10001:10001", OCW_FILES, "list"],
      [sbx?.Id, "10001:10001", OCW_FILES, "write"],
    ]);
    expect(seen[1]?.attachStdin).toBe(true);
    expect(seen[1]?.stdin.toString()).toBe("hello");
    expect(docker.calls.some((c) => c.path.includes("/archive"))).toBe(false);
  });

  it("on a stopped sandbox, uses a files helper on the same volume with no network, and leaves the sbx stopped", async () => {
    const { docker, seen } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    await sandboxes.stop({ target, reason: "user" });
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    await files.list({ target, path: "", hidden: true });

    const sbx = docker.container(nameFor("sbx", NS, AGENT));
    expect(sbx?.Running).toBe(false);
    const helper = docker.container(nameFor("files", NS, AGENT));
    expect(helper?.Running).toBe(true);
    const spec = helper?.Spec as {
      User: string;
      Cmd: string[];
      Labels: Record<string, string>;
      HostConfig: { NetworkMode: string; Mounts: unknown[]; ReadonlyRootfs: boolean; CapDrop: string[] };
    };
    expect(spec.User).toBe("10001:10001");
    expect(spec.Cmd).toEqual(["sleep", "300"]);
    expect(spec.Labels).toMatchObject({
      "ocw.kind": "files",
      "ocw.org": ORG,
      "ocw.agent": AGENT,
      "ocw.namespace": NS,
    });
    expect(spec.HostConfig.NetworkMode).toBe("none");
    expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(spec.HostConfig.Mounts).toEqual([
      { Type: "volume", Source: nameFor("ws", NS, AGENT), Target: "/workspace", ReadOnly: false },
    ]);
    expect(seen[0]?.containerId).toBe(helper?.Id);

    // A second op reuses the helper.
    await files.list({ target, path: "", hidden: true });
    expect(docker.containerCreates.filter((c) => c.path.includes("ocw-files-"))).toHaveLength(1);
  });

  it("a bot with no workspace volume → 404 not_found and no helper is created", async () => {
    const { docker } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    expect(await refusal(files.list({ target, path: "", hidden: true }))).toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(docker.containerCreates).toHaveLength(0);
  });

  it("a sandbox that goes away between finding it and the exec is read through the files helper, never as empty", async () => {
    const { docker, seen } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    const sbx = docker.container(nameFor("sbx", NS, AGENT));
    docker.beforeRequest = (method, path) => {
      if (method !== "POST" || path !== `/containers/${sbx?.Id}/exec`) return;
      docker.containers.delete(nameFor("sbx", NS, AGENT));
    };
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    await files.list({ target, path: "", hidden: true });
    expect(seen.map((c) => c.containerId)).toEqual([docker.container(nameFor("files", NS, AGENT))?.Id]);
  });

  it("a container that is gone twice is the service failing, not a missing file", async () => {
    const { docker, seen } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    docker.beforeRequest = (method, path) => {
      const id = /^\/containers\/([^/]+)\/exec$/.exec(path)?.[1];
      const c = method === "POST" && id ? docker.container(id) : null;
      if (c) docker.containers.delete(c.Name);
    };
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    expect(await refusal(files.list({ target, path: "", hidden: true }))).toMatchObject({
      code: "docker_unavailable",
      status: 503,
    });
    expect(seen).toHaveLength(0);
  });

  it("refuses a files helper whose labels name another bot (409 label_mismatch, no exec)", async () => {
    const { docker, seen } = helperDocker();
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    await sandboxes.stop({ target, reason: "user" });
    docker.containers.set(nameFor("files", NS, AGENT), {
      Id: "squat0000000",
      Name: nameFor("files", NS, AGENT),
      Labels: {
        "ocw.sandbox": "1",
        "ocw.namespace": NS,
        "ocw.org": ORG,
        "ocw.agent": "x",
        "ocw.kind": "files",
      },
      Running: true,
    });
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    expect(await refusal(files.list({ target, path: "", hidden: true }))).toMatchObject({
      code: "label_mismatch",
    });
    expect(seen).toHaveLength(0);
  });
});

describe("files: hash, move and the conditional write (07.25-04, D-09, D-27, D-31, D-38)", () => {
  const conditional = (path: string, content: string, ifSha: string) =>
    ({ target, path, content, encoding: "utf8", mode: "overwrite", ifSha }) as const;

  it("sha answers the sha256 of the file the helper hashed, inside the edit lock", async () => {
    const { ws, files, log } = setup();
    ws.files.set("notes/a.md", Buffer.from("héllo"));
    expect(await files.sha({ target, path: "notes/a.md" })).toEqual({ sha256: sha256("héllo") });
    expect(ws.calls.map((c) => c.cmd)).toEqual([[OCW_FILES, "sha", "notes/a.md"]]);
    expect(log).toEqual(["lock", "run:sha", "unlock"]);
  });

  it("sha of a folder → invalid_path; of a missing file → not_found; malformed helper output → 500", async () => {
    const { ws, files } = setup();
    ws.dirs.add("d");
    expect(await refusal(files.sha({ target, path: "d" }))).toMatchObject({
      code: "invalid_path",
      status: 422,
    });
    expect(await refusal(files.sha({ target, path: "nope" }))).toMatchObject({
      code: "not_found",
      status: 404,
    });
    ws.run = async () => ({ exitCode: 0, stdout: Buffer.from("not-a-hash"), overflow: false });
    const { files: files2 } = setup(ws);
    expect(await refusal(files2.sha({ target, path: "x" }))).toMatchObject({ status: 500 });
  });

  it("a stale ifSha answers version_conflict and the file is unchanged", async () => {
    const { ws, files } = setup();
    ws.files.set("a.md", Buffer.from("old"));
    expect(await refusal(files.write(conditional("a.md", "mine", sha256("other"))))).toMatchObject({
      code: "version_conflict",
      status: 409,
    });
    expect(ws.files.get("a.md")?.toString()).toBe("old");
  });

  it("a fresh ifSha writes and counts the quota like an overwrite", async () => {
    const { ws, files, room, log } = setup();
    ws.files.set("a.md", Buffer.from("old"));
    const sha = sha256("old");
    const content = Buffer.from("nouveau ✓");
    const res = await files.write({
      target,
      path: "a.md",
      content: content.toString("base64"),
      encoding: "base64",
      mode: "overwrite",
      ifSha: sha,
    });
    expect(res).toEqual({ path: "a.md", size: content.length });
    expect(ws.calls.map((c) => c.cmd)).toEqual([[OCW_FILES, "write", "a.md", "overwrite-if", sha]]);
    expect(ws.calls[0]?.stdin?.equals(content)).toBe(true);
    expect(room.incoming).toEqual([content.length]);
    expect(room.recorded).toEqual([100 + content.length]);
    expect(log).toEqual(["lock", "room", "run:write", "unlock"]);
    expect(ws.files.get("a.md")?.equals(content)).toBe(true);
  });

  it("a conditional write on a full workspace is refused before the helper runs", async () => {
    const { ws, files, room } = setup();
    ws.files.set("a.md", Buffer.from("old"));
    room.full = true;
    expect(await refusal(files.write(conditional("a.md", "new", sha256("old"))))).toMatchObject({
      code: "disk_full",
    });
    expect(ws.calls).toHaveLength(0);
  });

  it("filesMove renames inside the edit lock and answers the new path", async () => {
    const { ws, files, log } = setup();
    ws.dirs.add("notes");
    ws.dirs.add("archive");
    ws.files.set("notes/a.md", Buffer.from("a"));
    expect(await files.move({ target, from: "notes", to: "archive/notes" })).toEqual({
      path: "archive/notes",
    });
    expect(ws.calls.map((c) => c.cmd)).toEqual([[OCW_FILES, "mv", "notes", "archive/notes"]]);
    expect(ws.files.get("archive/notes/a.md")?.toString()).toBe("a");
    expect(log).toEqual(["lock", "run:mv", "unlock"]);
  });

  it("filesMove onto an existing path answers target_exists, and both entries keep their content", async () => {
    const { ws, files } = setup();
    ws.files.set("a.md", Buffer.from("a"));
    ws.files.set("b.md", Buffer.from("b"));
    expect(await refusal(files.move({ target, from: "a.md", to: "b.md" }))).toMatchObject({
      code: "target_exists",
      status: 409,
    });
    expect([ws.files.get("a.md")?.toString(), ws.files.get("b.md")?.toString()]).toEqual(["a", "b"]);
  });

  it("a move of a missing file answers not_found; a move out of the workspace answers invalid_path", async () => {
    const { ws, files } = setup();
    ws.files.set("a.md", Buffer.from("a"));
    ws.escapes.add("link/out.md");
    expect(await refusal(files.move({ target, from: "nope.md", to: "x.md" }))).toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(await refusal(files.move({ target, from: "a.md", to: "link/out.md" }))).toMatchObject({
      code: "invalid_path",
      status: 422,
    });
    expect(ws.files.has("a.md")).toBe(true);
  });

  it("an old helper's exit 2 answers update_pending for sha, move and a conditional write, never a 500", async () => {
    const { ws, files } = setup();
    ws.files.set("a.md", Buffer.from("a"));
    ws.oldHelper = true;
    for (const op of [
      files.sha({ target, path: "a.md" }),
      files.move({ target, from: "a.md", to: "b.md" }),
      files.write(conditional("a.md", "b", sha256("a"))),
    ]) {
      expect(await refusal(op)).toMatchObject({ code: "update_pending", status: 503 });
    }
    // The commands every image knows keep working on the old helper.
    expect(
      await files.write({ target, path: "a.md", content: "c", encoding: "utf8", mode: "overwrite" }),
    ).toEqual({ path: "a.md", size: 1 });
  });

  it("exit 2 of list keeps today's 500 docker_unavailable", async () => {
    const ws = new MiniWorkspace();
    ws.run = async () => ({ exitCode: 2, stdout: Buffer.alloc(0), overflow: false });
    const { files } = setup(ws);
    expect(await refusal(files.list({ target, path: "", hidden: true }))).toMatchObject({
      code: "docker_unavailable",
      status: 500,
    });
  });

  it("upload and create keep exists for exit 5 (the move-only mapping does not leak)", async () => {
    const { ws, files } = setup();
    ws.files.set("a.bin", Buffer.from("a"));
    expect(
      await refusal(
        files.upload({ target, path: "a.bin", data: Buffer.from("b").toString("base64"), overwrite: false }),
      ),
    ).toMatchObject({ code: "exists", status: 409 });
    expect(
      await refusal(files.write({ target, path: "a.bin", content: "b", encoding: "utf8", mode: "create" })),
    ).toMatchObject({ code: "exists", status: 409 });
  });

  it("unconditional writes and uploads stay outside the edit lock", async () => {
    const { files, log } = setup();
    await files.write({ target, path: "a.md", content: "a", encoding: "utf8", mode: "overwrite" });
    await files.upload({ target, path: "b.bin", data: "Yg==", overwrite: true });
    expect(log).not.toContain("lock");
  });
});

describe("files: the per-target edit lock and a sleeping sandbox (07.25-04, D-31, T-0725-04-T, T-0725-04-D)", () => {
  const OTHER = { orgId: ORG, agentId: "0199f0a0-2222-7000-8000-00000000000c" };

  function heldDocker() {
    const docker = new FakeDocker();
    const seen: ExecCall[] = [];
    const releases: Array<() => void> = [];
    let hold = false;
    docker.onExec = async (call) => {
      seen.push(call);
      if (call.cmd[1] === "write" && hold) await new Promise<void>((resolve) => releases.push(resolve));
      if (call.cmd[1] === "write") return { exitCode: 0, stdout: String(call.stdin.length) };
      if (call.cmd[1] === "sha") return { exitCode: 0, stdout: sha256("x") };
      if (call.cmd[1] === "mv") return { exitCode: 0, stdout: call.cmd[3] ?? "" };
      return { exitCode: 0 };
    };
    return {
      docker,
      seen,
      holdWrites: () => {
        hold = true;
      },
      release: () => {
        hold = false;
        for (const r of releases.splice(0)) r();
      },
    };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  async function boot(d: ReturnType<typeof heldDocker>) {
    const sandboxes = createSandboxes({ docker: d.docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    return { sandboxes, files };
  }

  it("two conditional writes on one target run one after the other; a write on another bot does not wait", async () => {
    const d = heldDocker();
    const { sandboxes, files } = await boot(d);
    await sandboxes.ensure(target);
    await sandboxes.ensure(OTHER);
    d.holdWrites();
    const first = files.write({
      target,
      path: "a.md",
      content: "1",
      encoding: "utf8",
      mode: "overwrite",
      ifSha: sha256("x"),
    });
    await tick();
    const second = files.write({
      target,
      path: "a.md",
      content: "2",
      encoding: "utf8",
      mode: "overwrite",
      ifSha: sha256("x"),
    });
    const elsewhere = files.move({ target: OTHER, from: "a.md", to: "b.md" });
    await tick();
    const writesOf = (agentId: string) =>
      d.seen.filter(
        (c) => c.cmd[1] === "write" && d.docker.container(nameFor("sbx", NS, agentId))?.Id === c.containerId,
      );
    expect(writesOf(AGENT)).toHaveLength(1);
    expect(await elsewhere).toEqual({ path: "b.md" });
    d.release();
    await first;
    await tick();
    d.release();
    await second;
    const order = writesOf(AGENT).map((c) => c.stdin.toString());
    expect(order).toEqual(["1", "2"]);
  });

  it("the ops never start the sbx: on a stopped sandbox they run in the network-none files helper", async () => {
    const d = heldDocker();
    const { sandboxes, files } = await boot(d);
    await sandboxes.ensure(target);
    await sandboxes.stop({ target, reason: "idle" });
    const sbx = d.docker.container(nameFor("sbx", NS, AGENT));
    const startsBefore = d.docker.calls.filter((c) => c.path.endsWith(`${sbx?.Id}/start`)).length;
    expect(await files.sha({ target, path: "a.md" })).toEqual({ sha256: sha256("x") });
    expect(await files.move({ target, from: "a.md", to: "b.md" })).toEqual({ path: "b.md" });
    expect(
      await files.write({
        target,
        path: "b.md",
        content: "y",
        encoding: "utf8",
        mode: "overwrite",
        ifSha: sha256("x"),
      }),
    ).toEqual({ path: "b.md", size: 1 });
    const helper = d.docker.container(nameFor("files", NS, AGENT));
    expect(d.seen.map((c) => [c.containerId, c.cmd[1]])).toEqual([
      [helper?.Id, "sha"],
      [helper?.Id, "mv"],
      [helper?.Id, "write"],
    ]);
    expect(d.docker.container(nameFor("sbx", NS, AGENT))?.Running).toBe(false);
    expect(d.docker.calls.filter((c) => c.path.endsWith(`${sbx?.Id}/start`))).toHaveLength(startsBefore);
  });
});

describe("files routes on the sandboxd server", () => {
  const TOKEN = "t".repeat(40);

  async function serve() {
    const { createServer } = await import("./server");
    const docker = new FakeDocker();
    const stored = new Map<string, Buffer>();
    docker.onExec = (call) => {
      const [, sub, path = ""] = call.cmd;
      if (sub === "write") {
        stored.set(path, call.stdin);
        return { exitCode: 0, stdout: String(call.stdin.length) };
      }
      if (sub === "read") {
        const f = stored.get(path);
        return f
          ? { exitCode: 0, stdout: Buffer.concat([Buffer.from(`${f.length}\n`), f]) }
          : { exitCode: 4 };
      }
      return { exitCode: 0 };
    };
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    const server = createServer({ token: TOKEN, sandboxes, files });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;
    const call = async (path: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
    };
    return { server, call, stored, docker };
  }

  it("accepts a 2 MiB upload (base64 over 1 MiB) while other routes keep the 1 MiB body limit", async () => {
    const { server, call, stored } = await serve();
    try {
      const bytes = Buffer.alloc(2 * 1024 * 1024, 9);
      const up = await call("/v1/files/upload", {
        target,
        path: "reports/q3.csv",
        data: bytes.toString("base64"),
        overwrite: false,
      });
      expect(up.status).toBe(200);
      expect(up.json).toEqual({ path: "reports/q3.csv", size: bytes.length });
      expect(stored.get("reports/q3.csv")?.equals(bytes)).toBe(true);

      const exec = await call("/v1/sandboxes/exec", {
        target,
        argv: ["echo", "x".repeat(1500 * 1024)],
        cwd: "",
        timeoutMs: 5000,
        yieldMs: 0,
      });
      expect(exec.status).toBe(413);
    } finally {
      server.close();
    }
  });

  it("refuses a path that fails the contract with 400 and never echoes it; a read returns utf8", async () => {
    const { server, call, docker } = await serve();
    try {
      const SENTINEL = "SENTINEL-path-81c2";
      for (const path of [`../${SENTINEL}`, `/etc/${SENTINEL}`, ""]) {
        const res = await call("/v1/files/read", { target, path });
        expect(res.status).toBe(400);
        expect(res.text).not.toContain(SENTINEL);
      }
      expect(docker.execCreates).toHaveLength(0);
      await call("/v1/files/write", {
        target,
        path: "n.txt",
        content: "hello",
        encoding: "utf8",
        mode: "create",
      });
      const read = await call("/v1/files/read", { target, path: "n.txt" });
      expect(read.json).toMatchObject({ content: "hello", encoding: "utf8", size: 5, truncated: false });
      const missing = await call("/v1/files/read", { target, path: "nope.txt" });
      expect(missing.status).toBe(404);
      expect(missing.json).toEqual({ error: { code: "not_found", message: expect.any(String) } });
    } finally {
      server.close();
    }
  });
});

describe("transfer body limits (07.8-11: the API sends up to 50 MiB as base64 JSON, ~67 MiB)", () => {
  const MiB = 1024 * 1024;

  it("upload, download and import accept bodies of at least 70 MiB; write stays ~1.4 MiB; the rest keep 1 MiB", async () => {
    const { BODY_LIMITS, MAX_BODY_BYTES } = await import("./server");
    for (const op of ["filesUpload", "filesDownload", "filesImport"] as const) {
      expect(BODY_LIMITS[op], op).toBeGreaterThanOrEqual(70 * MiB);
    }
    expect(BODY_LIMITS.filesWrite).toBeLessThan(2 * MiB);
    expect(MAX_BODY_BYTES).toBe(MiB);
    for (const op of ["exec", "ensure", "filesList", "filesRead", "policy"] as const) {
      expect(BODY_LIMITS[op as keyof typeof BODY_LIMITS], op).toBeUndefined();
    }
  });

  it("a 50 MiB upload (the API's largest, about 67 MiB of JSON) is accepted end to end", async () => {
    const { createServer } = await import("./server");
    const docker = new FakeDocker();
    let received = 0;
    docker.onExec = (call) => {
      if (call.cmd[1] === "write") {
        received = call.stdin.length;
        return { exitCode: 0, stdout: String(call.stdin.length) };
      }
      return { exitCode: 0 };
    };
    const sandboxes = createSandboxes({ docker, ns: NS, runtime: "auto", image: "sbx:test" });
    sandboxes.setPolicy(testPolicy(ORG));
    await sandboxes.ensure(target);
    const files = createFiles({
      sandboxes,
      quota: { assertRoom: async () => 0, afterWrite: () => {}, afterChange: async () => {} },
    });
    const TOKEN = "t".repeat(40);
    const server = createServer({ token: TOKEN, sandboxes, files });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;
    try {
      const body = JSON.stringify({
        target,
        path: "big.bin",
        data: Buffer.alloc(SANDBOX_LIMITS.uploadMaxBytes, 3).toString("base64"),
        overwrite: false,
      });
      expect(Buffer.byteLength(body)).toBeGreaterThan(66 * MiB);
      const res = await fetch(`http://127.0.0.1:${port}/v1/files/upload`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ path: "big.bin", size: SANDBOX_LIMITS.uploadMaxBytes });
      expect(received).toBe(SANDBOX_LIMITS.uploadMaxBytes);
    } finally {
      server.close();
    }
  }, 60_000);
});

describe("media chunk", () => {
  it("returns a bounded binary suffix and checks path confinement before reading", async () => {
    const { files, ws } = setup();
    ws.files.set("clip.mp4", Buffer.from([0, 255, 1, 2]));
    const input = { target, path: "clip.mp4", offset: 1, length: 20 };
    expect(await files.chunk(input)).toEqual({ size: 4, data: "/wEC" });
    ws.escapes.add(input.path);
    await expect(files.chunk(input)).rejects.toMatchObject({ code: "invalid_path" });
  });
});
