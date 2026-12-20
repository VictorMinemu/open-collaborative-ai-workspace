import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assertIsolated } from "../infra/messaging/isolated.mjs";

test("the generic infrastructure glob cannot impersonate a run or silently skip a partially configured proof", async () => {
  const { proofScope } = await import("../infra/messaging/smoke-env.mjs");
  assert.equal(typeof proofScope({}), "string");
  for (const key of ["OCW_E2E_MESSAGING", "OCW_E2E_MESSAGING_RUN", "OCW_MESSAGING_EVIDENCE_DIR"]) {
    for (const value of ["", "0", "1"]) assert.equal(proofScope({ [key]: value }), false);
  }
  for (const file of ["cell-smoke", "broker-smoke", "evidence"]) {
    const text = await readFile(new URL(`../infra/messaging/${file}.test.mjs`, import.meta.url), "utf8");
    assert.match(text, /skip: proofScope\(process.env\)/);
  }
});

test("only fresh disposable projects with dedicated storage, explicit ports and loopback data are accepted", () => {
  const env = {
    OCW_E2E_MESSAGING: "1",
    OCW_E2E_ENV_FILE: "/tmp/fixture/run.env",
    COMPOSE_PROJECT_NAME: "ocw-msg-66",
    OCW_E2E_STORAGE_PROJECT: "ocw-msg-66-storage",
    OCW_E2E_API_PORT: "6690",
    OCW_E2E_WEB_PORT: "6689",
    OCW_E2E_FAKE_PORT: "6691",
    OCW_E2E_STORAGE_PORT: "6692",
    OCW_E2E_SANDBOX_PORT: "6693",
    OCW_E2E_TEI_PORT: "6696",
    OCW_POSTGRES_PORT: "6602",
    OCW_REDIS_PORT: "6603",
    DATABASE_URL: "postgres://127.0.0.1:6602/ocw",
    AUTH_DATABASE_URL: "postgres://127.0.0.1:6602/ocw",
    MIGRATOR_DATABASE_URL: "postgres://127.0.0.1:6602/ocw",
    MIGRATE_SUPERUSER_URL: "postgres://127.0.0.1:6602/ocw",
    REDIS_URL: "redis://127.0.0.1:6603/0",
  };
  assertIsolated(env);
  for (const patch of [
    { NODE_ENV: "production" },
    { OCW_E2E_SANDBOX_PORT: "6690" },
    { OCW_E2E_ENV_FILE: ".env" },
    { COMPOSE_PROJECT_NAME: "default" },
    { OCW_E2E_STORAGE_PROJECT: "ocw-e2e-storage" },
    { DATABASE_URL: "postgres://example.test/ocw" },
    { OCW_E2E_TEI_PORT: "6692" },
    { OCW_E2E_API_PORT: "4290" },
    { OCW_E2E_API_HOST: "0.0.0.0" },
    { OCW_E2E_STORAGE_PROJECT: undefined },
  ])
    assert.throws(() => assertIsolated({ ...env, ...patch }));
});
test("keeps the serial lock, refuses a generic stack, and disables capture including failure traces", async () => {
  const runner = await readFile(new URL("./e2e-isolated.sh", import.meta.url), "utf8");
  assert.match(runner, /LOCK=\/tmp\/ocw-e2e.lock/);
  assert.ok(
    runner.indexOf("infra/messaging/isolated.mjs") > runner.indexOf("lock (portable)") &&
      runner.indexOf("infra/messaging/isolated.mjs") < runner.indexOf("project_compose ps"),
  );
  assert.match(runner, /testing-messaging-e2e/);
  const config = await readFile(new URL("../e2e/playwright.config.ts", import.meta.url), "utf8");
  for (const property of ["trace", "screenshot", "video"])
    assert.match(config, new RegExp(`${property}: .*"off"`));
});
test("uses separate small networks for owned services even if the default Docker address pools are full", async () => {
  const source = await readFile(new URL("./e2e-isolated.sh", import.meta.url), "utf8");
  assert.match(source, /messaging-project\.yaml/);
  assert.match(source, /messaging-storage\.yaml/);
  assert.match(source, /\.0\/28/);
  assert.match(source, /\.16\/28/);
});
test("preflights the private setup file without running shell in it", async () => {
  const runner = await readFile(new URL("./e2e-isolated.sh", import.meta.url), "utf8");
  const index = runner.indexOf("infra/messaging/isolated.mjs --environment");
  assert.ok(index > 0 && index < runner.indexOf('set -a; . "$E2E_ENV_FILE"'));
  assert.match(runner, /OCW_MESSAGING_EVIDENCE_DIR=/);
});
test("only the two fixed messaging proofs can omit Next and the worker lock still guards them", async () => {
  const s = await readFile(new URL("./e2e-isolated.sh", import.meta.url), "utf8");
  for (const name of ["cell-smoke", "broker-smoke"]) {
    assert.ok(s.includes(`node --test infra/messaging/${name}.test.mjs`));
  }
  assert.ok(s.indexOf("lock (portable)") < s.indexOf("need_build=$rebuild_web"));
  assert.match(s, /\[ "\$messaging_headless" = 0 \] && \[ "\$need_build" -eq 1 \]/);
  assert.equal(s.match(/^\s*messaging_headless=1\b/gm)?.length, 1);
  assert.match(
    s,
    /if \[ "\$cmd" = "bash scripts\/background-cell-proof\.sh" \]; then\s+\[ "\$messaging" != 1 \]/,
  );
  assert.match(
    s,
    /\[ "\$messaging_headless" = 1 \] \|\| \[ "\$background_proof" -eq 1 \] \|\| curl -sf -o \/dev\/null "\$OCW_E2E_BASE_URL\/login"/,
  );
});
