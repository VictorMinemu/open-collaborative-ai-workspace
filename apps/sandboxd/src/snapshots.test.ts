import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFiles } from "./files";
import { createSandboxes } from "./sandboxes";
import { nameFor } from "./spec";
import { type ExecCall, FakeDocker } from "./testing/fake-docker";
import { testPolicy } from "./testing/policy";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const ns = "ocw-0730-test";
const target = { orgId: randomUUID(), agentId: randomUUID() };
const turnId = randomUUID();
const path = "report.md";
const changes = [{ kind: "modified", path, hasCopy: true, before: 5, after: 3, sha256: digest("new") }];
async function fixture(mode: "shared" | "tar-pipe" = "shared") {
  const docker = new FakeDocker();
  const sandboxes = createSandboxes({ ns, snapshotMode: mode, docker, runtime: "auto", image: "sbx:test" });
  sandboxes.setPolicy(testPolicy(target.orgId));
  await sandboxes.ensure(target);
  const calls: ExecCall[] = [];
  let value = "first";
  docker.onExec = (call) => {
    calls.push(call);
    const [, arg] = call.cmd;
    if (arg === "turns")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          turns: [{ eventId: turnId, count: 1, createdAt: new Date().toISOString() }],
        }),
      };
    if (arg === "diff") return { exitCode: 0, stdout: JSON.stringify({ changes, expired: false }) };
    if (arg === "read") return { exitCode: 0, stdout: "first" };
    if (arg === "write") {
      value = call.stdin.toString();
      return { exitCode: 0, stdout: String(value.length) };
    }
    if (arg === "sha") return { exitCode: 0, stdout: digest(value) };
    if (call.cmd[0] === "/bin/tar") return { exitCode: 0, stdout: "bounded archive" };
    return { exitCode: 0 };
  };
  const files = createFiles({
    sandboxes,
    quota: {
      async assertRoom() {
        return 0;
      },
      afterWrite() {},
      async afterChange() {},
    },
  });
  return { docker, sandboxes, files, calls, value: () => value };
}
describe("snapshot broker", () => {
  it("keeps the earlier bytes under lock on a private mount and restores only over the selected digest", async () => {
    const { files, calls, docker, value, sandboxes } = await fixture();
    await files.write({ target, path, turnId, content: "new", mode: "overwrite", encoding: "utf8" });
    expect(calls.map((c) => c.cmd[1])).toEqual(["keep", "write"]);
    const snap = docker.container(nameFor("snap", ns, target.agentId));
    expect(snap?.Spec).toMatchObject({
      HostConfig: {
        NetworkMode: "none",
        ReadonlyRootfs: true,
        Mounts: [
          { Target: "/workspace", ReadOnly: true },
          { Target: "/snap", ReadOnly: false },
        ],
      },
    });
    expect(calls[0]?.containerId).toBe(snap?.Id);
    expect(JSON.stringify(docker.container(nameFor("sbx", ns, target.agentId))?.Spec)).not.toContain("/snap");
    expect((await files.snapshots.turns({ target })).turns[0]?.eventId).toBe(turnId);
    expect((await files.snapshots.changes({ target, turnId })).changes).toEqual(changes);
    expect(
      Buffer.from((await files.snapshots.read({ target, turnId, path })).data, "base64").toString(),
    ).toBe("first");
    const restore = { target, turnId, paths: [path], ifSha: { [path]: digest("new") } };
    await expect(
      files.snapshots.restore({ ...restore, ifSha: { [path]: digest("first") } }),
    ).rejects.toMatchObject({ code: "changed_since" });
    expect(value()).toBe("new");
    expect(await files.snapshots.restore(restore)).toEqual({ restored: 1 });
    expect(value()).toBe("first");
    expect(calls.find((c) => c.cmd[3] === "overwrite-if")?.cmd.at(-1)).toBe(digest("new"));
    await sandboxes.reapFilesHelpers(Date.now() + 310000, 60000);
    expect(docker.container(nameFor("snap", ns, target.agentId))).toBeNull();
    expect(docker.volumes.has(nameFor("snap", ns, target.agentId))).toBe(true);
    await sandboxes.purge(target);
    expect(docker.volumes.size).toBe(0);
  });
  it.each(["shared", "tar-pipe"] as const)(
    "captures the command manifest once per turn using %s",
    async (mode) => {
      const { sandboxes, calls } = await fixture(mode);
      const input = { target, turnId, argv: ["pwd"], cwd: "", timeoutMs: 5000, yieldMs: 500 };
      await sandboxes.exec(input);
      await sandboxes.exec(input);
      const captures = calls.filter((call) => call.cmd[0] === "/usr/local/bin/ocw-snap");
      expect(captures.map((c) => c.cmd[1])).toEqual([mode === "shared" ? "manifest" : "tar-pipe"]);
      if (mode === "tar-pipe") expect(captures[0]?.stdin.toString()).toBe("bounded archive");
    },
  );
});
