// node --test 'scripts/**/*.test.mjs'
//
// The server installer (scripts/install.sh): it refuses unusable arguments before touching the host, and --dry-run
// prints the whole plan (clone, `ocw setup`, `ocw enable proxy`, `docker compose up`) without running any of it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const INSTALL = path.join(path.dirname(fileURLToPath(import.meta.url)), "install.sh");
const run = (args) => spawnSync("bash", [INSTALL, ...args], { encoding: "utf8" });
const has = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const tmp = mkdtempSync(path.join(tmpdir(), "ocw-install-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe("install.sh arguments", () => {
  it("can plan just the Linux Work Zone tools without touching Docker or the workspace", () => {
    const r = run(["--prepare-runtime-only", "--runtime-user", "ocw", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /bubblewrap socat ripgrep libreoffice-writer/);
    assert.match(r.stdout, /as ocw/);
    assert.doesNotMatch(r.stdout, /docker compose|git clone|ocw\.mjs/);
  });

  it("refuses ambiguous preparation options and invalid service users before installing", () => {
    for (const arg of ["root", "-u", "one two", "0", "../ocw"]) {
      assert.match(run(["--prepare-runtime-only", "--runtime-user", arg, "--dry-run"]).stderr, /non-root/);
    }
    assert.equal(run(["--prepare-runtime-only", "--no-runtime-tools", "--dry-run"]).status, 1);
  });

  it("--help prints the usage and exits 0", () => {
    const r = run(["--help"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Usage: install\.sh --domain <host>/);
  });

  it("needs --domain unless --local", () => {
    const r = run([]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--domain <host> is required/);
  });

  for (const bad of [
    "https://ocw.example.com",
    "ocw.example.com:8443",
    "ocw.example.com/x",
    "*.example.com",
    "a b",
  ]) {
    it(`refuses --domain ${JSON.stringify(bad)}`, () => {
      const r = run(["--domain", bad, "--dry-run"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /bare host name or IPv4 address/);
    });
  }

  it("refuses --local with --domain, an unknown --tls and a relative --dir", () => {
    assert.match(run(["--local", "--domain", "ocw.example.com"]).stderr, /exclude each other/);
    assert.match(run(["--domain", "ocw.example.com", "--tls", "acme"]).stderr, /--tls only takes 'internal'/);
    assert.match(run(["--local", "--dir", "relative/path"]).stderr, /--dir must be an absolute path/);
    assert.match(run(["--bogus"]).stderr, /unknown option: --bogus/);
  });
});

// Exercise the administrator path in a scratch filesystem. No package manager or policy loader runs.
function runtimeHost() {
  const dir = mkdtempSync(path.join(tmp, "runtime-"));
  const bin = path.join(dir, "bin");
  const profile = path.join(dir, "etc/apparmor.d/bwrap-userns-restrict");
  const source = path.join(dir, "usr/share/apparmor/extra-profiles/bwrap-userns-restrict");
  for (const folder of [bin, path.dirname(profile), path.dirname(source)])
    mkdirSync(folder, { recursive: true });
  writeFileSync(source, "Ubuntu profile");
  writeFileSync(path.join(dir, "restriction"), "1\n");
  const script = readFileSync(INSTALL, "utf8")
    .replaceAll("/etc/apparmor.d", `${dir}/etc/apparmor.d`)
    .replaceAll("/usr/share/apparmor", `${dir}/usr/share/apparmor`)
    .replaceAll("/usr/bin/", `${bin}/`)
    .replaceAll("/etc/os-release", `${dir}/os-release`)
    .replace("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", `${dir}/restriction`)
    .replace("/var/log/ocw-install.log", `${dir}/log`);
  writeFileSync(path.join(dir, "os-release"), "ID=ubuntu\n");
  writeFileSync(path.join(dir, "install.sh"), script);
  const stub = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("uname", "echo Linux");
  stub("id", 'if [ "$2" = ocw ]; then echo 1001; else echo 0; fi');
  stub("dpkg-query", "test -f packages && echo installed");
  stub("apt-get", 'echo "$*" >> apt; touch packages');
  stub("apparmor_parser", 'test "$1" = -a && test -f "$2" && touch loaded');
  stub("runuser", 'echo "$*" >> probes; test "$2" = ocw && test -f loaded');
  for (const tool of ["bwrap", "socat", "rg", "libreoffice", "unzip"]) stub(tool, "exit 1");
  return {
    dir,
    profile,
    prepare: () =>
      spawnSync("bash", ["install.sh", "--prepare-runtime-only", "--runtime-user", "ocw"], {
        cwd: dir,
        env: { PATH: `${bin}:/usr/bin:/bin` },
        encoding: "utf8",
      }),
  };
}

describe("Linux Work Zone host preparation", () => {
  it("installs the tools once and retries the non-root probe after loading Ubuntu's profile", () => {
    const { dir, profile, prepare } = runtimeHost();
    const result = prepare();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /sandbox ready as ocw/);
    const apt = readFileSync(path.join(dir, "apt"), "utf8");
    assert.match(apt, /bubblewrap socat ripgrep libreoffice-writer unzip/);
    assert.equal(readFileSync(profile, "utf8"), "Ubuntu profile");
    assert.equal(readFileSync(path.join(dir, "probes"), "utf8").match(/--unshare-user/g)?.length, 2);
    assert.equal(prepare().status, 0);
    assert.equal(readFileSync(path.join(dir, "apt"), "utf8"), apt);
  });

  it("leaves a managed profile alone and reports a denied namespace instead of claiming readiness", () => {
    const { dir, profile, prepare } = runtimeHost();
    writeFileSync(profile, "managed");
    const result = prepare();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /user namespace as ocw/);
    assert.doesNotMatch(result.stdout, /sandbox ready/);
    assert.equal(existsSync(path.join(dir, "loaded")), false);
    assert.equal(readFileSync(profile, "utf8"), "managed");
  });
});

// The dry run reads the host (Docker, Node) but changes nothing; without Docker it can only plan on apt hosts.
const canPlan = has("docker", ["compose", "version"]) || has("apt-get", ["--version"]);

describe("install.sh --dry-run", { skip: canPlan ? false : "no Docker and no apt-get on this host" }, () => {
  it("plans clone, setup, the proxy and the build without running them", () => {
    const dir = path.join(tmp, "ocw");
    const r = run(["--dry-run", "--domain", "ocw.example.com", "--dir", dir, "--ref", "v1.2.3"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry-run\] git clone --quiet --depth 1 --branch v1\.2\.3 /);
    // A release's images carry its tag, so `ocw upgrade` keeps them for a rollback.
    assert.match(r.stdout, /\[dry-run\] node -- .*\/ocw\/scripts\/ocw\.mjs setup --image-tag v1\.2\.3\n/);
    assert.match(
      r.stdout,
      /\[dry-run\] node -- .*scripts\/ocw\.mjs enable proxy --site-address ocw\.example\.com --no-up/,
    );
    assert.match(r.stdout, /\[dry-run\] \(cd .*\/ocw && docker compose up -d --build --wait\)/);
    assert.match(r.stdout, /https:\/\/ocw\.example\.com\/setup/);
    assert.equal(existsSync(dir), false, "a dry run creates nothing");
  });

  it("an IPv4 address gets Caddy's internal CA and the root-certificate hint", () => {
    const r = run(["--dry-run", "--domain", "203.0.113.7", "--dir", path.join(tmp, "ip"), "--ref", "main"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Caddy's internal CA/);
    assert.match(r.stdout, /root\.crt/);
  });

  it("a downloaded copy outside a checkout clones the repository into /opt/ocw", () => {
    const copy = path.join(tmp, "downloaded", "install.sh");
    mkdirSync(path.dirname(copy), { recursive: true });
    copyFileSync(INSTALL, copy);
    const r = spawnSync("bash", [copy, "--dry-run", "--domain", "ocw.example.com", "--ref", "main"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stdout,
      /\[dry-run\] git clone --quiet --depth 1 --branch main --filter=blob:none --sparse https:\/\/github\.com\/VictorMinemu\/open-collaborative-ai-workspace\.git \/opt\/ocw/,
    );
    assert.match(
      r.stdout,
      /\[dry-run\] git -C \/opt\/ocw sparse-checkout set --no-cone \/\* !\/\.planning\//,
    );
    assert.doesNotMatch(r.stdout, /Using this checkout/);
  });

  it("without --ref, installs the newest stable release (never a pre-release), and main when there is none", () => {
    const repo = path.join(tmp, "origin");
    const git = (...args) =>
      spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-C", repo, ...args], {
        encoding: "utf8",
      });
    mkdirSync(repo);
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "x");
    const plan = () =>
      run([
        "--dry-run",
        "--domain",
        "ocw.example.com",
        "--dir",
        path.join(tmp, "rel"),
        "--repo",
        `file://${repo}`,
      ]);
    assert.match(plan().stdout, /git clone --quiet --depth 1 --branch main /);
    for (const tag of ["v0.2.0", "v0.10.0", "v0.11.0-rc.1", "latest"]) git("tag", tag);
    const r = plan();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /git clone --quiet --depth 1 --branch v0\.10\.0 /);
    assert.match(r.stdout, /ocw\.mjs setup --image-tag v0\.10\.0\n/);
  });

  it("--local skips the proxy and points at localhost", () => {
    const r = run(["--dry-run", "--local", "--dir", path.join(tmp, "local"), "--ref", "main"]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /enable proxy/);
    assert.match(r.stdout, /http:\/\/localhost:3000\/setup/);
  });
});
