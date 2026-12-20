import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { browserNetworkSpec, egressNetworkSpec, networkSpec } from "../../apps/sandboxd/src/spec";
import { Id } from "../../packages/contracts/src/common";

type SandboxActor = { project: string; orgId: string; agentId: string };

/**
 * Only the private, single-worker test profile can reserve these bridges.
 * Reuse sandboxd's exact specs. Explicit /28s keep one fresh install independent
 * of the host's remaining default network pools. Docker rejects any overlap.
 */
export function privateNetworkArgs(env: NodeJS.ProcessEnv, actor?: SandboxActor): string[][] {
  const block = Number(env.OCW_KEYS_BLOCK);
  const dir = env.OCW_KEYS_RUN_DIR;
  const id = env.OCW_KEYS_RUN_ID;
  const ns = `ocw-keys-${block}-${id}`;
  if (
    env.NODE_ENV === "production" ||
    env.OCW_KEYS_PRIVATE !== "1" ||
    env.OCW_KEYS_SANDBOX !== "1" ||
    env.OCW_KEYS_BLOCK !== String(block) ||
    !Number.isInteger(block) ||
    block < 10 ||
    block > 654 ||
    !id ||
    !/^[0-9a-f]{12}$/.test(id) ||
    !dir ||
    dirname(resolve(dir)) !== resolve(tmpdir()) ||
    !/^ocw-keys-[a-zA-Z0-9]{6}$/.test(basename(dir)) ||
    env.OCW_E2E_ENV_FILE !== join(dir, ".env") ||
    env.COMPOSE_PROJECT_NAME !== `ocw-keys-${block}` ||
    env.OCW_E2E_SANDBOX_NS !== ns ||
    existsSync(join(dir, "released"))
  )
    throw Error("Missing isolated broker lease");
  const root = lstatSync(dir);
  const claim = join(dir, "claimed");
  if (
    !root.isDirectory() ||
    root.mode & 0o077 ||
    (process.getuid && root.uid !== process.getuid()) ||
    !lstatSync(claim).isFile() ||
    readFileSync(claim, "utf8") !== id
  ) {
    throw Error("Missing isolated broker lease");
  }

  function create(
    offset: number,
    spec: {
      Name: string;
      Internal: boolean;
      Labels: Record<string, string>;
      Options?: Record<string, string>;
    },
  ) {
    const subnet = `10.${250 - Math.floor(block / 256)}.${block % 256}.${offset}/28`;
    return [
      "network",
      "create",
      "--driver",
      "bridge",
      "--subnet",
      subnet,
      ...(spec.Internal ? ["--internal"] : []),
      ...Object.entries(spec.Options ?? {}).flatMap(([key, value]) => ["--opt", `${key}=${value}`]),
      ...Object.entries(spec.Labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      spec.Name,
    ];
  }
  if (!actor)
    return [
      create(96, { Name: `${ns}-sites`, Internal: true, Labels: { "ocw.namespace": ns } }),
      create(112, egressNetworkSpec(ns)),
    ];
  if (
    (actor.project !== "desktop" && actor.project !== "mobile") ||
    !Id.safeParse(actor.orgId).success ||
    !Id.safeParse(actor.agentId).success
  ) {
    throw Error("Invalid isolated broker target");
  }
  const target = { ns, orgId: actor.orgId, agentId: actor.agentId };
  const base = actor.project === "desktop" ? 128 : 160;
  return [create(base, networkSpec(target)), create(base + 16, browserNetworkSpec(target))];
}

/** Never look up or adopt unrelated networks. The isolated runner's
 * namespace cleanup covers these objects on success and partial startup. */
export function reservePrivateNetworks(actor?: SandboxActor) {
  const commands = privateNetworkArgs(process.env, actor);
  for (const args of commands) {
    try {
      execFileSync("docker", args, { stdio: "ignore", timeout: 20000 });
    } catch {
      throw Error("Unable to reserve an isolated broker network");
    }
  }
}
