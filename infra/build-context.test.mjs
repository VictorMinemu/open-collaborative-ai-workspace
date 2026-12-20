import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const privateMobileFiles = [
  "apps/mobile/credentials.json",
  "apps/mobile/android/app/signing-release.keystore",
  "apps/mobile/android/signing/upload.jks",
  "apps/mobile/android/key.properties",
  "apps/mobile/android/local.properties",
  "apps/mobile/android/app/google-services.json",
  "apps/mobile/GoogleService-Info.plist",
  "apps/mobile/ios/Workspace/GoogleService-Info.plist",
  "apps/mobile/ios/profiles/Workspace.mobileprovision",
  "apps/mobile/ios/release.p12",
  "apps/mobile/keys/signing.pfx",
  "infra/push/AuthKey_Synthetic.p8",
];
const mobileSources = [
  "apps/mobile/app.config.ts",
  "apps/mobile/modules/ocw-inbox/ios/Transport.swift",
  "apps/mobile/modules/ocw-inbox/android/src/main/AndroidManifest.xml",
];
test("Git omits local mobile signing material and keeps the native sources", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ocw-ignore-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // This synthetic repository uses only our ignore file, independent of a contributor's global excludes.
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
  };
  copyFileSync(new URL("../.gitignore", import.meta.url), join(cwd, ".gitignore"));
  execFileSync("git", ["init", "--quiet", "--template="], { cwd, env, stdio: "pipe" });
  const input = [...mobileSources, ...privateMobileFiles, ".env.example", ".env.local", ""].join("\n");
  const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
    cwd,
    env,
    input,
    encoding: "utf8",
    stdio: "pipe",
  });
  assert.deepEqual(ignored.trimEnd().split(/\r?\n/), [...privateMobileFiles, ".env.local"]);
});

test("the shared Docker context admits production workers but leaves out local credentials and proof material", (t) => {
  // COPY from a synthetic workspace to test Docker's own matching and negation rules.
  // Never give the builder access to an operator's checkout in this test.
  const dir = mkdtempSync(join(tmpdir(), "ocw-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  mkdirSync(source);
  copyFileSync(new URL("../.dockerignore", import.meta.url), join(source, ".dockerignore"));
  writeFileSync(join(source, "Dockerfile"), "FROM scratch\nCOPY . /\n");
  const allowed = [
    ...mobileSources,
    ".env.example",
    "apps/api/src/main.ts",
    "apps/api/src/modules/keychain/import-worker.mjs",
    "apps/api/src/modules/local-folders/result-worker.mjs",
    "apps/web/app/globals.css",
    "packages/contracts/src/device-link.ts",
  ];
  const denied = [
    ...privateMobileFiles,
    ".env",
    "apps/web/.env.local",
    "infra/local/issuer.key",
    "infra/local/certificate.pem",
    "secrets/provider",
    "backups/private.tar",
    "apps/web/.next-e2e/keys-65/cache/frame",
    "apps/mobile/.expo/settings.json",
    "apps/api/src/testing-mcp-issuer.ts",
    "apps/api/src/testing-native-host.ts",
    "apps/api/src/testing-native-provider.ts",
    "infra/keys-issuer/resource.cfg",
    "e2e/native/fixture-control.ts",
    "e2e/.auth/fixture.json",
    "apps/desktop/test-results/browser/error-context.md",
    ".playwright-mcp/replay.png",
    "tmp/0730-shots/example.png",
  ];
  for (const file of [...allowed, ...denied]) {
    const path = join(source, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture\n");
  }
  execFileSync(
    "docker",
    [
      "buildx",
      "build",
      "--pull=false",
      "--network=none",
      "--provenance=false",
      "--output=type=local,dest=out",
      "source",
    ],
    { cwd: dir, stdio: "pipe", timeout: 60_000 },
  );
  const included = (file) => existsSync(join(dir, "out", file));
  assert.deepEqual(allowed.filter(included), allowed);
  assert.deepEqual(denied.filter(included), []);
});
