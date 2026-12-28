// node --test scripts/test-containers.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { findOrphans, findOwn, parseProcesses, reapOrphans } from "./test-containers.mjs";

const T = Date.parse("2026-12-28T12:00:00Z");
const MIN = 60_000;
const container = (id, createdMin, extra = {}) => ({
  id,
  name: id,
  image: "pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab",
  createdMs: T + createdMin * MIN,
  labels: { "org.testcontainers": "true", "org.testcontainers.lang": "node" },
  ...extra,
});
const runner = (startedMin, args = "/usr/bin/node /repo/node_modules/vitest/vitest.mjs run") => ({
  startedMs: T + startedMin * MIN,
  args,
});
const ids = (containers, processes) =>
  findOrphans({ containers, processes, now: T + 60 * MIN }).map((c) => c.id);

test("a container is an orphan only when no living test run is older than it", () => {
  const old = container("old", 0);
  const live = container("live", 30);
  assert.deepEqual(ids([old, live], []), ["old", "live"]);
  assert.deepEqual(ids([old, live], [runner(20)]), ["old"]);
  assert.deepEqual(ids([old, live], [runner(-5), runner(20)]), []);
  // The Docker machine's clock may be a little behind the host's.
  assert.deepEqual(ids([container("skew", 19)], [runner(20)]), []);
});

test("only this repository's test containers are ever candidates", () => {
  const others = [
    container("compose", 0, { labels: { "com.docker.compose.project": "ocw-e2e" } }),
    container("other-language", 0, {
      labels: { "org.testcontainers": "true", "org.testcontainers.lang": "java" },
    }),
    container("other-image", 0, { image: "mysql:9" }),
    container("reaper", 0, { image: "testcontainers/ryuk:0.14.0" }),
    container("too-new", 59.5),
  ];
  assert.deepEqual(ids(others, []), []);
  assert.deepEqual(
    ids([container("r", 0, { image: "redis:8" }), container("g", 0, { image: "dxflrs/garage:v2.4.1" })], []),
    ["r", "g"],
  );
});

test("process lines are read with their start time; only test runners count as owners", () => {
  const list = parseProcesses(
    [
      "  101 Mon Dec 28 15:38:01 2026     node (vitest 3)",
      "  102 Mon Dec  7 05:08:01 2026     /opt/node /a b/node_modules/vitest/vitest.mjs run",
      "garbage",
    ].join("\n"),
  );
  assert.equal(list.length, 2);
  assert.equal(new Date(list[1].startedMs).getDate(), 7);
  const c = container("c", 0);
  for (const args of ["/usr/bin/node server.js", "/bin/zsh -c vitest", "vim vitest.config.ts"])
    assert.deepEqual(ids([c], [runner(-5, args)]), ["c"], args);
  for (const args of [
    "node (vitest 3)",
    "/x/node --test infra/ci/slots.test.mjs",
    "node packages/db/scripts/upgrade-baseline.mjs",
  ])
    assert.deepEqual(ids([c], [runner(-5, args)]), [], args);
});

test("nothing is removed when the owners cannot be known", () => {
  const removed = [];
  const io = (extra) => ({
    env: {},
    dockerHost: () => "unix:///var/run/docker.sock",
    inContainer: () => false,
    containers: () => [container("a", 0)],
    processes: () => [],
    now: () => T + 60 * MIN,
    remove: (list) => removed.push(...list.map((c) => c.id)),
    ...extra,
  });
  assert.equal(reapOrphans(io({ env: { CI: "true" } })).length, 0);
  assert.equal(reapOrphans(io({ dockerHost: () => "tcp://10.0.0.2:2376" })).length, 0);
  assert.equal(reapOrphans(io({ dockerHost: () => null })).length, 0);
  assert.equal(reapOrphans(io({ inContainer: () => true })).length, 0);
  assert.equal(reapOrphans(io({ processes: () => null })).length, 0);
  assert.deepEqual(removed, []);
  assert.equal(reapOrphans(io()).length, 1);
  assert.deepEqual(removed, ["a"]);
});

test("an ended run finds its own servers by their published ports, and nothing else", () => {
  const mine = container("mine", 0, { ports: [55001] });
  const others = [
    container("another-run", 0, { ports: [55002] }),
    container("compose", 0, { ports: [55001], labels: { "com.docker.compose.project": "ocw-e2e" } }),
    container("stopped", 0, { ports: [] }),
  ];
  assert.deepEqual(
    findOwn([mine, ...others], new Set([55001])).map((c) => c.id),
    ["mine"],
  );
  assert.deepEqual(findOwn([mine, ...others], new Set()), []);
});
