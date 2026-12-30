import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { lint } from "../../scripts/guard/codeowners.mjs";

const root = new URL("../../apps/messaging-whatsapp/", import.meta.url);
test("the worker, private control plane, public gateway and shared contracts all have reviewers", async () => {
  const text = await readFile(new URL("../../.github/CODEOWNERS", import.meta.url), "utf8");
  const paths = [
    "apps/messaging-whatsapp/package.json",
    "apps/messaging-whatsapp/src/socket.ts",
    "apps/api/src/modules/messaging/credentials.ts",
    "apps/api/src/modules/agent-channel/external.ts",
    "apps/api/src/modules/model-gateway/external-generation.ts",
    "apps/api/src/config/messaging-tariffs.ts",
    "packages/contracts/src/messaging-link.ts",
    "apps/web/components/messaging/whatsapp.tsx",
    "infra/messaging/package-review.mjs",
  ];
  const required = paths.map((file) => ({ area: "external messaging", file }));
  // Scope this check to the listed boundaries. The repository guard separately
  // checks every pattern against the full Git index.
  const missing = lint(text, paths, required).filter((failure) => failure.includes("external messaging"));
  assert.deepEqual(missing, []);
});
test("single-account image runs without shell privileges, persistent state or public ports", async () => {
  const docker = await readFile(new URL("Dockerfile", root), "utf8");
  assert.match(docker, /--frozen-lockfile --ignore-scripts/);
  assert.match(docker, /USER 10003:10003/);
  assert.match(docker, /ENTRYPOINT \["node", "\/app\/worker.mjs"\]/);
  assert.doesNotMatch(docker, /^(EXPOSE|VOLUME|ARG |ENV .*TOKEN)/m);
  const context = await readFile(new URL("Dockerfile.dockerignore", root), "utf8");
  assert.ok(context.startsWith("**\n"));
  assert.ok(!context.includes("!.env") && !context.includes("!secrets"));
  assert.ok(context.includes("**/*.test.ts") && context.includes("apps/messaging-whatsapp/src/testing*.ts"));
  assert.ok(docker.indexOf("node infra/messaging/package-review.mjs --check-lock") > 0);
  assert.ok(docker.indexOf("--check-lock") < docker.indexOf("pnpm install"));
  // ADR-0197: the reviewed patch is in the context and in place before the review and both installs.
  const patch = "patches/@whiskeysockets__baileys@7.1.0.patch";
  assert.ok(context.includes(`!${patch}\n`));
  assert.ok(docker.indexOf(`COPY ${patch} patches/`) < docker.indexOf("--check-lock"));
  assert.match(docker, new RegExp(`cp --parents [^\\n]*${patch.replaceAll(".", "\\.")}`));
  assert.match(docker, /USER 10003:10003\nRUN --network=none node .*@whiskeysockets\/baileys/);
  assert.match(docker, /RUN --network=none node .*import\("sharp"\).*versions\.vips/);
});
test("only the dedicated worker owns the reviewed release and installation is inert", async () => {
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  assert.equal(pkg.dependencies["@whiskeysockets/baileys"], "7.1.0");
  assert.equal(pkg.dependencies.sharp, "0.35.4");
  assert.match(pkg.scripts.build, /&& node --check dist\/worker\.mjs$/);
  for (const other of ["../api", "../web", "../openclaw-channel", "../../packages/contracts"]) {
    const manifest = JSON.parse(await readFile(new URL(other + "/package.json", root), "utf8"));
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      assert.equal(
        Object.keys(manifest[section] ?? {}).some((k) => /baileys|libsignal|protococktail/i.test(k)),
        false,
      );
    }
  }
  const workspace = await readFile(new URL("../../pnpm-workspace.yaml", root), "utf8");
  assert.match(workspace, /allowBuilds:\n(?: {2}[^\n]+\n)* {2}"@whiskeysockets\/baileys": false/m);
  assert.doesNotMatch(workspace.split("minimumReleaseAgeExclude:")[1], /baileys|libsignal|protococktail/);
  const docker = await readFile(new URL("Dockerfile", root), "utf8");
  // Legacy deployment lost both sharp ARM64 binaries despite a populated
  // store. A second filtered production install preserves the frozen graph.
  assert.doesNotMatch(docker, /\bdeploy --prod\b/);
  assert.match(
    docker,
    /RUN --network=none [^\n]+\n[^\n]+pnpm install --prod --offline --frozen-lockfile --ignore-scripts/,
  );
  assert.equal(docker.match(/pnpm install /g)?.length, 2);
  for (const line of docker
    .split("\n")
    .filter((l) => l.includes("pnpm ") && /\b(?:install|deploy)\b/.test(l))) {
    assert.match(line, /--ignore-scripts/);
    assert.match(line, /--frozen-lockfile/);
  }
  assert.match(docker, /COPY --from=\w+ [^\n]*node_modules \/app\/node_modules/);
  const entry = await readFile(new URL("src/main.ts", root), "utf8");
  assert.doesNotMatch(entry, /console\.|process\.env|fakePackage|readFile|createServer/);
});

test("a private build directory cannot leave the offline cell's compiled plugin unreadable", async () => {
  const harness = await readFile(new URL("./cell-smoke.mjs", import.meta.url), "utf8");
  assert.match(harness, /await mkdir\(dir, \{ mode: 0o700 \}\)/);
  assert.match(harness, /COPY --chown=root:root --chmod=u=rwX,go=rX plugin \/opt\/ocw\/openclaw-channel/);
  assert.match(harness, /"--user",\s*"node"/);
  assert.match(harness, /"--read-only"/);
});
