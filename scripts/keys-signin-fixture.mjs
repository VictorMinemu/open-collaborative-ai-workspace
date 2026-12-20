/** Disposable synthetic service. No operator-supplied registration, key, host or credential. */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const digest = (value) => createHash("sha256").update(value).digest("hex");
export function provision(env) {
  const { OCW_KEYS_RUN_DIR: dir, OCW_KEYS_RUN_ID: id, OCW_KEYS_BLOCK: block } = env;
  const port = Number(block) * 100 + 94;
  if (
    !dir ||
    !id ||
    !/^\w{12}$/.test(id) ||
    !/^\d{2,3}$/.test(block) ||
    port > 65535 ||
    env.NODE_ENV === "production" ||
    env.OCW_KEYS_PRIVATE !== "1" ||
    env.OCW_KEYS_SIGNIN !== "1" ||
    env.OCW_E2E_ENV_FILE !== join(dir, ".env") ||
    env.OCW_E2E_IMAP_PORT !== String(port) ||
    statSync(dir).mode & 0o077 ||
    readFileSync(join(dir, "claimed"), "utf8") !== id
  )
    throw Error("Missing private lease");
  const save = (name, data) => writeFileSync(join(dir, name), data, { mode: 0o600, flag: "wx" });
  // Only the test prefix is known to the browser and diagnostic checks.
  // Each account still gets an independent 192 bits of random input.
  const accountValue = () => `ocw-test-private-${randomBytes(24).toString("base64url")}`;
  const username = "person@signin.ocw.test",
    password = accountValue(),
    enrollment = randomBytes(20).toString("hex");
  const shared = { username: "group@signin.ocw.test", password: accountValue() };
  const api = [
    "OCW_SIGNIN_SERVICES=local-fixture",
    `OCW_SIGNIN_FIXTURE_ACCOUNT=${digest(JSON.stringify([username, password]))}`,
    `OCW_SIGNIN_FIXTURE_FACTOR=${digest(enrollment)}`,
    `OCW_SIGNIN_FIXTURE_SHARED_ACCOUNT=${digest(JSON.stringify([shared.username, shared.password]))}`,
  ];
  const actor = { username, password, enrollment, shared };
  if (env.OCW_E2E_MAIL === "1") {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    // The local verifier requires test mode, which defaults to an idle job
    // worker. This profile also exercises the ordinary scheduled mailbox tick.
    api.push(
      "OCW_JOBS_WORKER=on",
      `OCW_SIGNIN_FIXTURE_MAIL_PORT=${port}`,
      `OCW_SIGNIN_FIXTURE_MAIL_KEY=${publicKey.export({ format: "der", type: "spki" }).toString("base64url")}`,
    );
    actor.mailKey = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  }
  save("signin-person.json", JSON.stringify(actor));
  save("signin-api.env", `${api.join("\n")}\n`);
  const local = join(dir, "signin-local");
  mkdirSync(local, { mode: 0o755 });
  const cert = join(local, "server.crt"),
    key = join(local, "server.key");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-days",
      "1",
      "-subj",
      "/CN=signin.ocw.test",
      "-addext",
      "subjectAltName=DNS:signin.ocw.test",
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore", timeout: 15000 },
  );
  // The private directory is mode 0700. Its read-only submount is used solely
  // by the unprivileged synthetic HTTPS service, never by a bot.
  chmodSync(key, 0o644);
  const pin = createHash("sha256")
    .update(new X509Certificate(readFileSync(cert)).publicKey.export({ format: "der", type: "spki" }))
    .digest("base64");
  const source = readFileSync("infra/sandbox/browser/Dockerfile", "utf8");
  if (
    !source.includes("USER 10001:10001") ||
    !source.includes("OCW_BROWSER_EXECUTABLE=/opt/chromium/chrome-headless-shell")
  )
    throw Error("Unrecognized broker image");
  // The real browser and broker run unchanged with a single pinned local test
  // certificate in the disposable image. No root store or global flag is changed.
  const wrapper = `RUN printf '%s\\n' '#!/bin/sh' 'exec /opt/chromium/chrome-headless-shell --ignore-certificate-errors-spki-list=${pin} "$@"' > /opt/chromium/test-launch && chmod 0555 /opt/chromium/test-launch
ENV OCW_BROWSER_EXECUTABLE=/opt/chromium/test-launch
USER 10001:10001`;
  save("signin-browser.Dockerfile", source.replace("USER 10001:10001", wrapper));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    provision(process.env);
  } catch {
    console.error("Private service preparation failed");
    process.exitCode = 1;
  }
}
