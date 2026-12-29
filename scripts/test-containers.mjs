#!/usr/bin/env node
// `pnpm test:clean`: removes the test containers that killed test runs left behind. `pnpm verify` also does it.
// Testcontainers' own reaper only acts once every test process on the machine has disconnected, and not at all if it
// died first. An orphan here is a container of ours with no living test run older than it: whatever run started it has
// ended. Compose stacks (e2e, gate, demo) are never touched: the agent that starts one takes it down.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Images that packages/db and apps/api start through Testcontainers. */
const IMAGES = /^(?:pgvector\/pgvector:|redis:8|dxflrs\/garage:|greenmail\/standalone:|openbao\/openbao:)/;
const RUNNER = /(?:^|\/)node(?:\s.*)?(?:\bvitest\b|\s--test\b|\bupgrade-baseline\b|\btestcontainers\b)/;
const MIN_AGE_MS = 60_000;
const CLOCK_SKEW_MS = 120_000;

/** Lines of `ps -Ao pid=,lstart=,args=`. */
export function parseProcesses(text) {
  return text.split("\n").flatMap((line) => {
    const m = /^\s*\d+\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    const startedMs = m ? Date.parse(m[1]) : Number.NaN;
    return Number.isNaN(startedMs) ? [] : [{ startedMs, args: m[2] }];
  });
}

const isTestContainer = (c) =>
  c.labels["org.testcontainers"] === "true" &&
  c.labels["org.testcontainers.lang"] === "node" &&
  IMAGES.test(c.image);

/** The test containers that publish one of `ports`: the shared servers of one run, whoever else is testing. */
export const findOwn = (containers, ports) =>
  containers.filter((c) => isTestContainer(c) && c.ports.some((port) => ports.has(port)));

export function findOrphans({ containers, processes, now }) {
  const oldestRun = Math.min(...processes.filter((p) => RUNNER.test(p.args)).map((p) => p.startedMs));
  return containers.filter(
    (c) => isTestContainer(c) && now - c.createdMs >= MIN_AGE_MS && c.createdMs + CLOCK_SKEW_MS < oldestRun,
  );
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });
  return res.status === 0 ? res.stdout : null;
}

const machine = {
  env: process.env,
  dockerHost: () =>
    process.env.DOCKER_HOST ||
    run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])?.trim() ||
    null,
  inContainer: () => existsSync("/.dockerenv"),
  containers: () => {
    const ids = run("docker", ["ps", "-aq", "--filter", "label=org.testcontainers=true"])
      ?.split("\n")
      .filter(Boolean);
    if (!ids?.length) return [];
    // A container that ends meanwhile makes `inspect` fail: the next run cleans up instead.
    return JSON.parse(run("docker", ["inspect", ...ids]) ?? "[]").map((c) => ({
      id: c.Id,
      name: c.Name.replace(/^\//, ""),
      image: c.Config.Image,
      createdMs: Date.parse(c.Created),
      labels: c.Config.Labels ?? {},
      ports: Object.values(c.NetworkSettings?.Ports ?? {}).flatMap((p) =>
        (p ?? []).map((b) => Number(b.HostPort)),
      ),
    }));
  },
  processes: () => {
    const text = run("ps", ["-Ao", "pid=,lstart=,args="]);
    const list = text === null ? [] : parseProcesses(text);
    return list.length > 0 ? list : null;
  },
  now: Date.now,
  // -v: with the anonymous volume that holds the throwaway database.
  remove: (list) => run("docker", ["rm", "-f", "-v", ...list.map((c) => c.id)]),
};

/** Removes the orphans and returns them. Does nothing where their owners could live out of sight. */
export function reapOrphans(io = machine) {
  if (io.env.CI || io.inContainer()) return [];
  if (!/^(?:unix|npipe):/.test(io.dockerHost() ?? "")) return [];
  // Containers first: one started after this line is not in the list.
  const containers = io.containers();
  if (containers.length === 0) return [];
  const processes = io.processes();
  if (!processes) return [];
  const orphans = findOrphans({ containers, processes, now: io.now() });
  if (orphans.length > 0) io.remove(orphans);
  return orphans;
}

/** Removes the shared servers of a run that has ended, given the ports they published. */
function reapOwn(ports, io = machine) {
  if (ports.size === 0 || !/^(?:unix|npipe):/.test(io.dockerHost() ?? "")) return [];
  const own = findOwn(io.containers(), ports);
  if (own.length > 0) io.remove(own);
  return own;
}

/** For `pnpm verify`: cleaning up never fails a run. `ownPorts`: the servers of the run that has just ended. */
export function reapQuietly(ownPorts = new Set()) {
  try {
    const removed = [...reapOwn(ownPorts), ...reapOrphans()];
    if (removed.length > 0) console.log(`verify: removed ${removed.length} containers of ended test runs`);
  } catch (error) {
    console.log(`verify: could not clean up old test containers (${error.message})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const orphans = reapOrphans();
  for (const c of orphans) console.log(`removed ${c.name} (${c.image.replace(/@sha256.*/, "")})`);
  console.log(`test containers: ${orphans.length} orphans removed`);
}
