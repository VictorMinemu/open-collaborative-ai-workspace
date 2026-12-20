import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkGroups, checkStack, gateCommands, humanReview } from "./chmu-agent-gate.mjs";

const project = "ocw-chmu-739-" + randomUUID().replaceAll("-", "").slice(0, 12);
const stack = {
  COMPOSE_PROJECT_NAME: project,
  OCW_E2E_STORAGE_PROJECT: project + "-storage",
  OCW_E2E_SANDBOX_NS: project,
  OCW_E2E_BASE_URL: "http://127.0.0.1:6989",
  OCW_E2E_API_URL: "http://127.0.0.1:6990",
  OCW_CHMU_EVIDENCE: "1",
  OCW_MODEL_PROVIDER: "mock",
  HOST: "127.0.0.1",
  OCW_E2E_SANDBOX: "fake",
  OCW_POSTGRES_PORT: "6987",
  OCW_REDIS_PORT: "6988",
  DATABASE_URL: "postgres://127.0.0.1:6987/ocw_e2e",
  REDIS_URL: "redis://127.0.0.1:6988/9",
  ...Object.fromEntries(
    ["WEB", "API", "FAKE", "STORAGE", "SANDBOX", "IMAP", "SMTP", "TEI"].map((name, i) => [
      "OCW_E2E_" + name + "_PORT",
      String(6989 + i),
    ]),
  ),
};
test("both reproduction recipes refuse another project, remote providers, pilot profiles or a shared port", () => {
  checkStack(stack);
  for (const change of [
    { OCW_CHMU_PROFILE: "one" },
    { OCW_CHMU_EVIDENCE: "0" },
    { OCW_E2E_STORAGE_PROJECT: project },
    { DATABASE_URL: "postgres://127.0.0.1:6987/ocw" },
    { REDIS_URL: "redis://127.0.0.1:6988/0" },
    { HOST: "0.0.0.0" },
    { OCW_MODEL_PROVIDER: "real" },
    { OCW_KEYS_PRIVATE: "1" },
    { OCW_E2E_API_URL: "https://elsewhere.invalid" },
    { OCW_E2E_WEB_PORT: "6979" },
    { OCW_E2E_TEI_PORT: "6991" },
  ])
    assert.throws(() => checkStack({ ...stack, ...change }));
  assert.deepEqual(
    gateCommands("agent").map(([name]) => name),
    ["realtime", "electron", "agent"],
  );
  const [[name, cmd, ...args]] = gateCommands("focused");
  assert.equal(name, "focused");
  assert.equal(cmd, "pnpm");
  assert.deepEqual(args.slice(-3), ["--project=desktop", "--project=mobile", "--workers=1"]);
  assert.equal(args.filter((arg) => arg.endsWith(".spec.ts")).length, 7);
  assert.throws(() => gateCommands("partial"));
});

test("only the setup dependency may skip on an initialized stack", () => {
  const rows = [{ scenario: "setup.spec.ts", project: "setup", status: "skipped" }];
  for (const project of ["desktop", "mobile"])
    for (let i = 0; i < 2; i++) rows.push({ scenario: "realtime-access.spec.ts", project, status: "passed" });
  const logs = (rs) => rs.map((r) => JSON.stringify(r)).join("\n");
  assert.equal(checkGroups("realtime", logs(rows)), 4);
  for (const bad of [
    rows.slice(1),
    rows.slice(0, -1),
    [...rows, rows[1]],
    rows.map((r, i) => (i === 1 ? { ...r, status: "skipped" } : r)),
    rows.map((r, i) => (i === 1 ? { ...r, project: "mobile" } : r)),
  ])
    assert.throws(() => checkGroups("realtime", logs(bad)));
});

test("an empty, duplicated, stale or partial digest set cannot publish a pass", () => {
  const a = "a".repeat(64),
    b = "b".repeat(64);
  const images = { "A/list-before.png": a, "A/dock-active.png": b };
  assert.doesNotThrow(() => humanReview(images, [b, a]));
  for (const denied of [[], [a], [a, a], [a, b, a], [b, "0".repeat(64)]])
    assert.throws(() => humanReview(images, denied));
});
