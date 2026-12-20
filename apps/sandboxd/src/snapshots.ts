import {
  SANDBOXD_ROUTES,
  type SandboxdInput,
  type SandboxdOutput,
  type SandboxdTarget,
  SNAPSHOT_LIMITS,
} from "@ocw/contracts";
import { SandboxdFailure, type Sandboxes } from "./sandboxes";

interface RestorePort {
  sha: (target: SandboxdTarget, path: string) => Promise<string | null>;
  replace: (target: SandboxdTarget, path: string, bytes: Buffer, ifSha: string | null) => Promise<unknown>;
  remove: (target: SandboxdTarget, path: string, ifSha: string) => Promise<void>;
  move: (target: SandboxdTarget, path: string, oldPath: string, ifSha: string) => Promise<void>;
}
function changed(): never {
  throw new SandboxdFailure("changed_since", 409, "the current file differs from the confirmed version");
}
function noCopy(): never {
  throw new SandboxdFailure("no_copy", 409, "the earlier bytes are not available");
}

type Ports = Pick<Sandboxes, "withFileLock"> & Partial<Pick<Sandboxes, "runSnapshot">>;
export function createSnapshots(broker: Ports, port: RestorePort) {
  async function run(target: SandboxdTarget, args: string[], maxStdout = 1024 * 1024) {
    if (!broker.runSnapshot)
      throw new SandboxdFailure("update_pending", 503, "the snapshot helper is not available");
    return (await broker.runSnapshot(target, args, { maxStdout })).stdout;
  }
  async function keep(target: SandboxdTarget, turnId: string, paths: string[], move = false) {
    await run(target, [move ? "move" : "keep", turnId, ...paths]);
  }
  async function turns({ target, path }: SandboxdInput<"snapTurns">): Promise<SandboxdOutput<"snapTurns">> {
    const result = await run(target, ["turns", ...(path ? [path] : [])]);
    return SANDBOXD_ROUTES.snapTurns.output.parse(JSON.parse(result.toString("utf8")));
  }
  async function changes({
    target,
    turnId,
  }: SandboxdInput<"snapChanges">): Promise<SandboxdOutput<"snapChanges">> {
    const result = await run(target, ["diff", turnId], 32 * 1024 * 1024);
    return SANDBOXD_ROUTES.snapChanges.output.parse(JSON.parse(result.toString("utf8")));
  }
  async function read({ target, turnId, path }: SandboxdInput<"snapRead">) {
    const bytes = await run(target, ["read", turnId, path], SNAPSHOT_LIMITS.copyBytes);
    return { data: bytes.toString("base64") };
  }
  async function restore(input: SandboxdInput<"snapRestore">) {
    const { target, paths, ifSha, turnId } = input;
    return broker.withFileLock(target, async () => {
      const byPath = new Map((await changes(input)).changes.map((row) => [row.path, row]));
      const planned: Array<() => Promise<unknown>> = [];
      // Preflight every path and copy before changing any one of them. The helper checks each digest again at commit.
      for (const path of paths) {
        const change = byPath.get(path);
        if (!change) noCopy();
        const confirmed = ifSha[path];
        if (confirmed === undefined || (await port.sha(target, path)) !== confirmed) changed();
        if (change.kind === "added") {
          if (!confirmed) changed();
          planned.push(() => port.remove(target, path, confirmed));
          continue;
        }
        if (!change.hasCopy) noCopy();
        const bytes = await run(target, ["read", turnId, path], SNAPSHOT_LIMITS.copyBytes);
        const old = change.oldPath;
        if (change.kind === "renamed" && old) {
          if (!confirmed || (await port.sha(target, old)) !== null || paths.includes(old)) changed();
          planned.push(async () => {
            await port.move(target, path, old, confirmed);
            return port.replace(target, old, bytes, confirmed);
          });
        } else planned.push(() => port.replace(target, path, bytes, confirmed));
      }
      try {
        for (const action of planned) await action();
      } catch (err) {
        if (
          err instanceof SandboxdFailure &&
          ["exists", "target_exists", "not_found", "version_conflict"].includes(err.code)
        )
          changed();
        throw err;
      }
      return { restored: paths.length };
    });
  }
  return { keep, turns, changes, read, restore };
}
