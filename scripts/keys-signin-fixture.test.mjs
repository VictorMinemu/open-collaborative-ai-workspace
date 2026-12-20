import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { privateSite } from "../infra/sandbox/test/fake-site.mjs";
import { provision } from "./keys-signin-fixture.mjs";

test("one leased synthetic service with an exact local certificate, private verifier and no production trust change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-test-signin-"));
  const load = (name) => readFileSync(join(dir, name), "utf8");
  const env = {
    OCW_KEYS_BLOCK: "65",
    OCW_KEYS_PRIVATE: "1",
    OCW_KEYS_SIGNIN: "1",
    OCW_KEYS_RUN_DIR: dir,
    OCW_KEYS_RUN_ID: "aa00ee336644",
    OCW_E2E_ENV_FILE: join(dir, ".env"),
    OCW_E2E_IMAP_PORT: "6594",
    OCW_E2E_MAIL: "1",
  };
  try {
    assert.throws(() => provision(env));
    writeFileSync(join(dir, "claimed"), env.OCW_KEYS_RUN_ID);
    for (const changed of [
      { NODE_ENV: "production" },
      { OCW_KEYS_SIGNIN: "0" },
      { OCW_E2E_IMAP_PORT: "143" },
      { OCW_KEYS_RUN_ID: "1122" },
    ]) {
      assert.throws(() => provision({ ...env, ...changed }));
    }
    provision(env);
    assert.throws(() => provision(env));
    const account = JSON.parse(load("signin-person.json"));
    const api = load("signin-api.env");
    assert.match(api, /^OCW_SIGNIN_SERVICES=local-fixture$/m);
    assert.match(api, /^OCW_SIGNIN_FIXTURE_MAIL_KEY=[A-Za-z0-9_-]{59}$/m);
    assert.ok(account.shared.username !== account.username && account.shared.password !== account.password);
    for (const synthetic of [account.password, account.shared.password])
      assert.ok(/^ocw-test-private-[A-Za-z0-9_-]{32}$/u.test(synthetic));
    assert.match(api, /^OCW_SIGNIN_FIXTURE_SHARED_ACCOUNT=[a-f0-9]{64}$/m);
    assert.equal(api.includes(account.shared.password), false);
    assert.equal(api.includes(account.password), false);
    assert.equal(api.includes(account.enrollment), false);
    assert.equal(api.includes(account.mailKey), false);
    assert.equal(statSync(join(dir, "signin-person.json")).mode & 0o077, 0);
    const build = load("signin-browser.Dockerfile");
    assert.match(build, /--ignore-certificate-errors-spki-list=[a-zA-Z0-9+/]{43}=/);
    assert.doesNotMatch(build, /--ignore-certificate-errors(?:\s|$)|BEGIN PRIVATE/);
    assert.doesNotMatch(
      readFileSync("infra/sandbox/browser/Dockerfile", "utf8"),
      /--ignore-certificate-errors/,
    );
    const cert = load("signin-local/server.crt");
    const leaf = new X509Certificate(cert);
    assert.equal(leaf.checkHost("signin.ocw.test"), "signin.ocw.test");
    assert.equal(leaf.checkHost("elsewhere.ocw.test"), undefined);
    const site = privateSite({ cert, key: load("signin-local/server.key") });
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    const status = (host, method = "GET") =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: site.address().port,
            method,
            ca: cert,
            servername: "signin.ocw.test",
            headers: { host },
            path: "/login",
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      assert.equal(await status("signin.ocw.test"), 200);
      assert.equal(await status("other.ocw.test"), 404);
      assert.equal(await status("signin.ocw.test", "POST"), 405);
    } finally {
      await new Promise((resolve) => site.close(resolve));
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the ordinary mailbox poller runs beside private delivery only in the mail profile", () => {
  for (const mail of ["0", "1"]) {
    const dir = mkdtempSync(join(tmpdir(), "ocw-test-signin-"));
    const id = "ef009977bbdd";
    try {
      writeFileSync(join(dir, "claimed"), id);
      provision({
        OCW_KEYS_BLOCK: "65",
        OCW_KEYS_PRIVATE: "1",
        OCW_KEYS_SIGNIN: "1",
        OCW_KEYS_RUN_DIR: dir,
        OCW_KEYS_RUN_ID: id,
        OCW_E2E_ENV_FILE: join(dir, ".env"),
        OCW_E2E_IMAP_PORT: "6594",
        OCW_E2E_MAIL: mail,
      });
      const api = readFileSync(join(dir, "signin-api.env"), "utf8");
      assert.equal(/^OCW_JOBS_WORKER=on$/m.test(api), mail === "1");
      assert.equal(/^OCW_SIGNIN_FIXTURE_MAIL_PORT=6594$/m.test(api), mail === "1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
