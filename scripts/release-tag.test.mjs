// node --test scripts/release-tag.test.mjs
// Review WR-06: the release workflow's two tag decisions. A workflow_dispatch rebuild is refused for a tag before
// v0.5.2 (its electron-builder config has neither the release names nor the update manifests), and a release is
// marked "Latest" only when it is a stable tag at least as new as the current latest release, so rebuilding an older
// tag never turns every device's /releases/latest back to it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "release-tag.mjs");

function run(...args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr };
}

describe("release-tag dispatch", () => {
  for (const tag of ["v0.5.2", "v0.5.3", "v0.6.0", "v1.0.0", "v0.5.10", "v0.5.3-rc.1"]) {
    it(`allows a rebuild of ${tag}`, () => {
      const res = run("dispatch", tag);
      assert.equal(res.status, 0, res.stderr);
    });
  }

  for (const tag of ["v0.5.1", "v0.5.0", "v0.4.9", "v0.5.2-rc.1", "v0.1.0"]) {
    it(`refuses a rebuild of ${tag}, saying why`, () => {
      const res = run("dispatch", tag);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /v0\.5\.2/);
    });
  }

  for (const bad of ["0.5.2", "v0.5", "main", "v0.5.2;rm", ""]) {
    it(`refuses a non-tag ${JSON.stringify(bad)} as a usage error`, () => {
      assert.equal(run("dispatch", bad).status, 2);
    });
  }
});

describe("release-tag latest", () => {
  const cases = [
    ["v0.5.3", "v0.5.2", "true"],
    ["v0.5.3", "v0.5.3", "true"],
    ["v0.5.10", "v0.5.9", "true"],
    ["v0.5.2", "", "true"],
    ["v0.5.2", "v0.5.3", "false"],
    ["v0.5.9", "v0.5.10", "false"],
    ["v0.5.4-rc.1", "v0.5.3", "false"],
    ["v0.7.5-staging.1", "v0.7.4", "false"],
    ["v0.7.5-staging.1", "", "false"],
    ["v1.0.0", "v0.9.9", "true"],
  ];
  for (const [tag, latest, want] of cases) {
    it(`${tag} over latest ${JSON.stringify(latest)} → ${want}`, () => {
      const res = run("latest", tag, latest);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, want);
    });
  }

  it("treats an unreadable current latest as none only when it is empty; anything else is a usage error", () => {
    assert.equal(run("latest", "v0.5.3", "garbage").status, 2);
    assert.equal(run("latest", "nope", "v0.5.3").status, 2);
  });

  it("refuses an unknown command", () => {
    assert.equal(run("publish", "v0.5.3").status, 2);
  });
});

// ADR-0109: the update channel a tag publishes to. A stable tag keeps latest*.yml; a `-staging.N` tag is a GitHub
// pre-release with staging*.yml; any other pre-release is refused, so no build ships a channel no desktop reads.
describe("release-tag channel", () => {
  for (const [tag, want] of [
    ["v0.7.5", "latest"],
    ["v1.0.0", "latest"],
    ["v0.7.5-staging.1", "staging"],
    ["v0.7.5-staging.12", "staging"],
  ]) {
    it(`${tag} → ${want}`, () => {
      const res = run("channel", tag);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, want);
    });
  }

  for (const tag of [
    "v0.7.5-rc.1",
    "v0.7.5-beta.1",
    "v0.7.5-staging",
    "v0.7.5-staging.01",
    "v0.7.5-staging.1.2",
  ]) {
    it(`refuses the pre-release ${tag}, naming the two channels`, () => {
      const res = run("channel", tag);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /-staging\.N/);
    });
  }

  for (const bad of ["0.7.5", "v0.7", "main", ""]) {
    it(`refuses a non-tag ${JSON.stringify(bad)} as a usage error`, () => {
      assert.equal(run("channel", bad).status, 2);
    });
  }
});

describe("release-unsigned.yml publishes each tag to its channel (ADR-0109)", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release-unsigned.yml"), "utf8");

  it("decides the channel with release-tag.mjs before anything is drafted", () => {
    const channel = workflow.indexOf('node scripts/release-tag.mjs channel "$TAG"');
    assert.ok(channel > 0);
    assert.ok(channel < workflow.indexOf("gh release create"));
  });

  it("collects, expects and downloads the channel's own manifests, never a fixed latest*.yml", () => {
    for (const fixed of ["latest-mac.yml", "latest-linux.yml", "latest.yml", "'latest*.yml'"])
      assert.equal(workflow.includes(fixed), false, `${fixed} is hard-coded`);
    for (const named of ['"$CHANNEL-mac.yml"', '"$CHANNEL-linux.yml"', '"$CHANNEL.yml"'])
      assert.ok(workflow.split(named).length > 2, `${named} must be collected and expected`);
  });

  it("publishes a staging tag as a pre-release that is never Latest; a stable tag as before", () => {
    assert.match(workflow, /gh release edit "\$TAG" --draft=false --prerelease --latest=false/);
    assert.match(workflow, /gh release edit "\$TAG" --draft=false --latest="\$mark"/);
    assert.match(workflow, /if \[\[ "\$TAG" == \*-\* \]\]; then args\+=\(--prerelease\); fi/);
  });

  it("gives electron-builder the full version, so a staging build carries its pre-release id", () => {
    assert.match(workflow, /npm pkg set version="\$\{TAG#v\}"/);
  });
});
