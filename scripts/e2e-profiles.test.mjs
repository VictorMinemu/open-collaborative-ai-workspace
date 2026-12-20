import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function runner(t, { env = {}, args = [], config = "./e2e/playwright.config.ts" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ocw-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `
      const file = process.argv[1];
      process.argv = ["node", "playwright", "test", "--config", file, ...process.argv.slice(2)];
      const mod = await import(file);
      const config = mod.default.default ?? mod.default;
      const projects = config.projects?.filter(p => ["desktop", "mobile"].includes(p.name)) ?? [];
      process.stdout.write(JSON.stringify({
        ignores: projects.map(p => [p.testIgnore].flat().map(rule => rule.source)),
        contextOff: process.env.PLAYWRIGHT_NO_COPY_PROMPT === "1",
        discard: config.preserveOutput === "never",
        captureOff: ["trace", "screenshot", "video"].every(opt => config.use[opt] === "off"),
        reporter: config.reporter[0][0]
      }));
    `,
      config,
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: 15000,
      env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, ...env },
    },
  );
  assert.equal(result.status, 0, "Unable to load the isolated runner configuration");
  return JSON.parse(result.stdout);
}

function checkProjects(config, { run = [], omit = [] }) {
  assert.equal(config.ignores.length, 2);
  for (const rules of config.ignores) {
    for (const name of [...run, ...omit]) {
      const ignored = rules.some((rule) => new RegExp(rule).test(`/repo/e2e/tests/${name}.spec.ts`));
      assert.equal(ignored, omit.includes(name), name);
    }
  }
}

test("the standard projects keep ordinary and disabled-feature controls on the stock stack", (t) => {
  const c = runner(t, { args: ["--project=desktop", "--shard=1/2", "--output", "chmu-results"] });
  checkProjects(c, {
    run: [
      "internal-search",
      "background-pulse",
      "mini-app-isolation",
      "mini-app-host-csp",
      "delg-sharing",
      "local-folders",
      "onboarding",
    ],
    omit: [
      "setup",
      "chmu-agent",
      "chmu-private",
      "messaging-links",
      "background-follow-ups",
      "delg-public",
      "mini-app-public",
      "mini-app-public-off",
      "mini-app-replies",
      "mini-app-tls",
    ],
  });
  // A broad selection can include the headless pairing flow.
  assert.match(c.reporter, /chmu-reporter/);
  assert.ok(c.contextOff && c.discard && c.captureOff);
  assert.equal(runner(t, { args: ["e2e/tests/local-folders.spec.ts"] }).reporter, "list");
});

test("mail and public-file prerequisites select their proofs without admitting other profiles", (t) => {
  checkProjects(
    runner(t, { env: { OCW_E2E_MAIL: "1", OCW_PUBLIC_FILE_ORIGIN: "http://files-public.localhost:6890" } }),
    {
      run: ["background-follow-ups", "delg-public"],
      omit: ["chmu-calendar", "messaging-inbox", "mini-app-bridge"],
    },
  );
});

test("the named private chat suite retains its own reporter and fail-closed fixture", (t) => {
  const c = runner(t, { args: ["-x", "e2e/tests/chmu-agent-window.spec.ts"] });
  checkProjects(c, { run: ["chmu-agent-window"], omit: ["messaging-links"] });
  assert.match(c.reporter, /chmu-reporter/);
  assert.ok(c.contextOff && c.discard && c.captureOff);
});

test("private messaging and mini app runs discard automatic diagnostics on failure", (t) => {
  const messaging = runner(t, { env: { OCW_E2E_MESSAGING: "1", OCW_E2E_MESSAGING_RUN: "dummy" } });
  checkProjects(messaging, { run: ["messaging-public"], omit: ["chmu-quote"] });
  assert.match(messaging.reporter, /messaging-reporter/);
  const apps = runner(t, { config: "./e2e/mini-app.config.ts", env: { OCW_MINI_APP_PROOF_KEY: "test" } });
  checkProjects(apps, {
    run: ["mini-app-submit", "mini-app-public-off", "mini-app-tls"],
    omit: ["chmu-calendar"],
  });
  assert.match(apps.reporter, /mini-app-reporter/);
  for (const profile of [messaging, apps])
    assert.ok(profile.contextOff && profile.discard && profile.captureOff);
});

test("listing all files still discovers every isolated profile without launching it", (t) => {
  checkProjects(runner(t, { args: ["--list"] }), {
    run: [
      "chmu-agent",
      "keys-owner",
      "messaging-public",
      "mini-app-replies",
      "delg-public",
      "background-follow-ups",
    ],
    omit: ["setup"],
  });
});

test("the packaged folders profile pins just the API issuer to its private loopback switch", () => {
  const script = readFileSync(new URL("./e2e-isolated.sh", import.meta.url), "utf8");
  // Exercise the checked argument prefix only. No lock, sourced file, database or service.
  const start = script.indexOf("E2E_DB=ocw_e2e");
  const end = script.indexOf("\nE2E_ENV_FILE=");
  assert.ok(start > 0 && end > start && end < script.indexOf("lock (portable)"));
  const profile = script.slice(start, end);
  assert.ok(profile.includes("OCW_E2E_PACKAGED_FOLDERS"));
  const check = (extra = {}) =>
    spawnSync(
      "bash",
      [
        "-euc",
        `${profile}\nif [ "$packaged_folders" -eq 1 ]; then echo selected; else echo ordinary; fi`,
        "test",
        "--cmd",
        "true",
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          COMPOSE_PROJECT_NAME: "ocw-folders-sample",
          OCW_E2E_STORAGE_PROJECT: "ocw-folders-sample-storage",
          OCW_E2E_ENV_FILE: "/tmp/disposable-folder-run",
          OCW_E2E_API_PORT: "6300",
          OCW_E2E_WEB_PORT: "6301",
          OCW_E2E_PACKAGED_FOLDERS: "1",
          OCW_E2E_FOLDER_LINK_PORT: "6397",
          ...extra,
        },
      },
    );
  assert.equal(check().stdout.trim(), "selected");
  assert.equal(check({ OCW_E2E_PACKAGED_FOLDERS: "0" }).stdout.trim(), "ordinary");
  for (const invalid of [
    { COMPOSE_PROJECT_NAME: "ocw-e2e" },
    { OCW_E2E_STORAGE_PROJECT: "ocw-e2e-storage" },
    { OCW_E2E_FOLDER_LINK_PORT: "6398" },
    { OCW_E2E_API_PORT: "6397" },
    { OCW_E2E_WEB_PORT: "3290" },
    { OCW_E2E_API_HOST: "0.0.0.0" },
    { OCW_E2E_ENV_FILE: ".env" },
    { OCW_E2E_MESSAGING: "1" },
    { OCW_KEYS_PRIVATE: "1" },
  ])
    assert.equal(check(invalid).status, 1);
  const privateOrigin = "OCW_PUBLIC_API_URL=http://127.0.0.1:6397";
  assert.equal(script.split(privateOrigin).length, 2);
  assert.match(
    script,
    /elif \[ "\$packaged_folders" -eq 1 \]; then\s+\(cd apps\/api && OCW_PUBLIC_API_URL=http:\/\/127\.0\.0\.1:6397 nohup node/,
  );
  assert.ok(
    script.includes(
      'export OCW_E2E_BASE_URL="$OCW_PUBLIC_WEB_URL" OCW_E2E_API_URL="$OCW_PUBLIC_API_URL" OCW_API_URL="$OCW_PUBLIC_API_URL"',
    ),
  );
});
