// Private artifact rehearsal. The stock Compose topology already has one HTTPS
// signing origin through Caddy. The host-based runner needs its own loopback edge.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { createServer, get } from "node:https";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { pauseCandidateRead } from "../../e2e/support/artifact-pause.ts";
import {
  assertArtifactProof,
  checkArtifactArgs,
  claimArtifactRun,
  issueArtifactProof,
  readProofFile,
  webFiles,
} from "../../e2e/support/artifact-proof.ts";
import { withArtifactObserver } from "../../e2e/support/artifact-receipts.ts";

const repo = resolve(import.meta.dirname, "../..");
const bucket = "/ocw-attachments/";
const loopback = "127.0.0.1";

function check(valid) {
  if (!valid) throw Error("Invalid isolated artifact fixture");
}

function localOrigin(value, secure) {
  const url = new URL(value);
  check(
    url.origin === value &&
      Number(url.port) >= 1024 &&
      (secure
        ? url.protocol === "https:" && [loopback, "localhost"].includes(url.hostname)
        : url.protocol === "http:" && url.hostname === loopback),
  );
  return url;
}

/** Verify the actual signing route with this run's root only. No redirects, proxy env or trust-store edits. */
export async function verifyArtifactTls(origin, ca) {
  localOrigin(origin, true);
  check(ca);
  return new Promise((done, reject) => {
    const req = get(
      origin + bucket,
      { agent: false, ca, rejectUnauthorized: true, signal: AbortSignal.timeout(5000) },
      (res) => {
        res.resume();
        try {
          check(res.socket.authorized && [200, 403, 404].includes(res.statusCode));
          const leaf = new X509Certificate(res.socket.getPeerCertificate().raw);
          done(
            createHash("sha256")
              .update(leaf.publicKey.export({ type: "spki", format: "der" }))
              .digest("base64"),
          );
        } catch {
          reject(Error("Invalid artifact TLS response"));
        }
      },
    );
    req.on("error", () => reject(Error("Artifact TLS verification failed")));
  });
}

function ephemeralIdentity(cwd) {
  const st = lstatSync(cwd);
  check(
    realpathSync(cwd) === cwd && st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0,
  );
  // OpenSSL writes both PEM blocks to our pipe. The private key never touches disk or argv.
  const bytes = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=OCW artifact fixture",
      "-days",
      "1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-addext",
      "extendedKeyUsage=serverAuth",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    { cwd, env: { PATH: process.env.PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const key = /-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----/u.exec(bytes)?.[0];
  const cert = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/u.exec(bytes)?.[0];
  check(key && cert);
  return { key, cert };
}

export async function startArtifactTls({ root, upstream, port = 0 }) {
  const target = localOrigin(upstream, false);
  check(Number.isInteger(port) && port >= 0 && port <= 65535);
  const identity = ephemeralIdentity(root);
  let origin;
  const server = createServer(identity, (req, res) => {
    // Preserve the original Host, octets, escaped path and query for SigV4.
    // Only the ciphertext-only envelope may cross this HTTP hop.
    if (
      req.headers.host !== origin?.slice(8) ||
      !(req.url.startsWith(bucket) || req.url.split("?")[0] === bucket.slice(0, -1)) ||
      Object.keys(req.headers).some((key) => key.includes("server-side-encryption-customer"))
    ) {
      res.writeHead(403).end();
      return;
    }
    const out = request(
      {
        host: loopback,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
        agent: false,
      },
      (reply) => {
        reply.on("error", () => res.destroy());
        const forward = () => {
          if (res.destroyed || reply.destroyed) {
            reply.destroy();
            res.destroy();
            return;
          }
          res.writeHead(reply.statusCode, reply.headers);
          reply.pipe(res);
        };
        // Keep the encrypted body on the upstream socket during the test.
        // HEAD, uploads, readiness probes and unrelated reads stay independent.
        if (
          req.method === "GET" &&
          reply.statusCode === 200 &&
          /^\/ocw-attachments\/session-artifacts\/candidate\/[0-9a-f-]{36}$/u.test(req.url.split("?")[0])
        ) {
          pauseCandidateRead(root).then(forward, () => {
            reply.destroy();
            res.destroy();
          });
        } else forward();
      },
    );
    out.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on("close", () => out.destroy());
    req.on("error", () => out.destroy());
    req.pipe(out);
  });
  async function close() {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  try {
    server.listen(port, loopback);
    await once(server, "listening");
    origin = `https://${loopback}:${server.address().port}`;
    const pin = await verifyArtifactTls(origin, identity.cert);
    return { origin, pin, ca: identity.cert, close };
  } catch {
    await close();
    throw Error("Artifact TLS listener failed");
  }
}

const webKeys = [
  "POSTGRES_PASSWORD",
  "OCW_DB_MIGRATOR_PASSWORD",
  "OCW_DB_APP_PASSWORD",
  "OCW_DB_AUTH_PASSWORD",
  "OCW_POSTGRES_PORT",
  "OCW_REDIS_PORT",
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "MIGRATOR_DATABASE_URL",
  "MIGRATE_SUPERUSER_URL",
  "REDIS_URL",
  "BETTER_AUTH_SECRET",
  "OCW_SETUP_TOKEN",
  "OCW_ENCRYPTION_KEY",
  "OCW_CELL_TOKEN",
  "COMPOSE_PROJECT_NAME",
];
export function artifactBrowserEnv(env) {
  const allowed = [
    "HOME",
    "PATH",
    "USER",
    "TMPDIR",
    "LANG",
    "PLAYWRIGHT_BROWSERS_PATH",
    "DISPLAY",
    "XDG_RUNTIME_DIR",
    "PRIVATE_RUN_DIR",
    "OCW_ART_PROOF",
    "OCW_SETUP_TOKEN",
    "OCW_CELL_TOKEN",
    "OCW_E2E_API_URL",
    "OCW_E2E_BASE_URL",
    "OCW_E2E_FAKE_URL",
    "OCW_S3_PUBLIC_URL",
    "OCW_S3_ENDPOINT",
  ];
  return Object.fromEntries(allowed.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
}

/** Do not source a shell file. Accept only loopback setup values and derive one dedicated project pair. */
export function webSettings(env) {
  check(checkArtifactArgs("web", env, []));
  const file = env.OCW_E2E_ENV_FILE;
  check(env.PRIVATE_RUN_DIR && file && realpathSync(file) === file && !file.startsWith(repo + sep));
  check((lstatSync(dirname(file)).mode & 0o077) === 0);
  const data = parseEnv(readProofFile(file));
  const project = data.COMPOSE_PROJECT_NAME;
  check(
    /^ocw-art-[a-z0-9-]{6,32}$/u.test(project) &&
      /^[a-f0-9]{32}$/u.test(data.OCW_SETUP_TOKEN) &&
      /^ocw_cell_[A-Za-z0-9_-]{43}$/u.test(data.OCW_CELL_TOKEN),
  );
  check(
    webKeys.every((key) => data[key]) &&
      !data.OCW_MODEL_PROVIDER &&
      !data.OCW_SANDBOX_URL &&
      !data.OCW_MESSAGING_URL,
  );
  const base = Number(data.OCW_POSTGRES_PORT) - 2;
  check(base >= 4100 && base <= 65000 && base % 100 === 0 && Number(data.OCW_REDIS_PORT) === base + 3);
  for (const name of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATOR_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "REDIS_URL",
  ]) {
    const url = new URL(data[name]),
      redis = name === "REDIS_URL";
    check(
      ["localhost", loopback].includes(url.hostname) &&
        !url.search &&
        !url.hash &&
        (redis
          ? url.protocol === "redis:" &&
            ["", "/", "/0"].includes(url.pathname) &&
            Number(url.port) === base + 3
          : url.protocol === "postgres:" && url.pathname === "/ocw" && Number(url.port) === base + 2),
    );
  }
  const settings = Object.fromEntries(webKeys.map((key) => [key, data[key]]));
  const named = {
    COMPOSE_PROJECT_NAME: project,
    OCW_E2E_STORAGE_PROJECT: `${project}-storage`,
    OCW_E2E_API_HOST: loopback,
  };
  for (const [i, name] of ["API", "WEB", "FAKE", "STORAGE", "TEI"].entries()) {
    const port = String(base + (name === "TEI" ? 16 : 10 + i));
    named[`OCW_E2E_${name}_PORT`] = port;
    settings[`${name}_PORT`] = port;
  }
  for (const [key, expected] of Object.entries(named)) check(env[key] === undefined || env[key] === expected);
  for (const name of [
    "NODE_EXTRA_CA_CERTS",
    "OCW_S3_PUBLIC_URL",
    "OCW_S3_ENDPOINT",
    "COMPOSE_FILE",
    "COMPOSE_PROFILES",
    "OCW_ART_RUN",
    "OCW_ART_LEASE",
    "OCW_ART_PROFILE",
    "OCW_E2E_MAIL",
    "OCW_E2E_CLAWHUB_URL",
    "OCW_PRESIDIO_URL",
    "OCW_MOCK_MODEL_BASE_URL",
    "OCW_SETUP_TOKEN",
    "OCW_CELL_TOKEN",
    "OCW_E2E_ADMIN_EMAIL",
    "OCW_E2E_ADMIN_PASSWORD",
  ])
    check(env[name] === undefined);
  return { ...settings, ...named, STORAGE_PROJECT: named.OCW_E2E_STORAGE_PROJECT };
}

function unusedProject(project) {
  for (const args of [
    ["ps", "-aq"],
    ["volume", "ls", "-q"],
    ["network", "ls", "-q"],
  ]) {
    const text = execFileSync(
      "docker",
      [...args, "--filter", `label=com.docker.compose.project=${project}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 },
    );
    check(!text.trim());
  }
}

/** Hash the local sources directly, including uncommitted and private candidate inputs. */
export function artifactRevision() {
  const hash = createHash("sha256");
  const files = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "compose.yaml",
    "compose.e2e.yaml",
    "scripts/e2e-isolated.sh",
  ];
  for (const dir of [
    "scripts/gate",
    "infra/caddy",
    "infra/fake-model",
    "apps/web/app",
    "apps/web/components",
    "apps/web/lib",
    "apps/web/hooks",
    "apps/api/src",
    "apps/desktop/src",
    "apps/desktop/e2e",
    "apps/local-runtime/src",
    "packages/contracts/src",
    "packages/db/src",
    "packages/realtime-client/src",
    "e2e/support",
    "e2e/tests",
    "e2e/compose",
  ]) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
      if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css|json|yaml|sql|sh)$/u.test(entry.name))
        files.push(join(entry.parentPath, entry.name));
  }
  files.push(
    "infra/caddy/Caddyfile",
    "e2e/playwright.config.ts",
    "e2e/playwright.compose.config.ts",
    "apps/web/next.config.ts",
  );
  for (const name of files.sort()) hash.update(name).update("\0").update(readFileSync(name)).update("\0");
  return hash.digest("hex");
}

export async function withArtifactProof(profile, env, build, ca, run) {
  const root = env.PRIVATE_RUN_DIR;
  const trust = join(root, "proof", "ca.pem");
  const receipt = join(root, "proof", `${profile}.json`);
  const pin = await verifyArtifactTls(env.OCW_S3_PUBLIC_URL, ca);
  const child = {
    ...artifactBrowserEnv(env),
    OCW_ART_PROFILE: profile,
    OCW_ART_RUN: randomBytes(16).toString("hex"),
    OCW_ART_REVISION: artifactRevision(),
    OCW_ART_BUILD: build,
    OCW_ART_PIN: pin,
    NODE_EXTRA_CA_CERTS: trust,
    OCW_E2E_ADMIN_EMAIL: env.OCW_E2E_ADMIN_EMAIL,
    OCW_E2E_ADMIN_PASSWORD: env.OCW_E2E_ADMIN_PASSWORD,
    PLAYWRIGHT_NO_COPY_PROMPT: "1",
  };
  if (profile !== "web") writeFileSync(trust, ca, { flag: "wx", mode: 0o600 });
  try {
    check(readProofFile(trust) === ca);
    issueArtifactProof(profile, child);
    try {
      const identity = assertArtifactProof(profile, child);
      const value = await run(child, identity);
      assertArtifactProof(profile, child);
      check(child.OCW_ART_REVISION === artifactRevision() && !existsSync(join(root, profile)));
      check((await verifyArtifactTls(env.OCW_S3_PUBLIC_URL, ca)) === pin);
      return value;
    } finally {
      rmSync(receipt);
    }
  } finally {
    if (profile !== "web") rmSync(trust);
  }
}

function checkLease(env) {
  const directory = join(env.PRIVATE_RUN_DIR, "proof");
  check(
    env.OCW_ART_PROOF === "1" &&
      env.OCW_ART_LEASE &&
      realpathSync(directory) === directory &&
      readProofFile(join(directory, "owner")) === env.OCW_ART_LEASE,
  );
}

async function serve(env) {
  const root = join(env.PRIVATE_RUN_DIR, "proof");
  const ca = join(root, "ca.pem"),
    ready = join(root, "ready");
  const controller = new AbortController();
  const parent = process.ppid;
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const proxy = await startArtifactTls({ root, upstream: env.OCW_S3_ENDPOINT });
  const heartbeat = setInterval(() => {
    if (process.ppid !== parent) stop();
  }, 1000);
  let hasCa = false,
    hasReady = false;
  try {
    writeFileSync(ca, proxy.ca, { flag: "wx", mode: 0o600 });
    hasCa = true;
    writeFileSync(ready, proxy.origin, { flag: "wx", mode: 0o600 });
    hasReady = true;
    if (!controller.signal.aborted) await once(controller.signal, "abort");
  } finally {
    clearInterval(heartbeat);
    await proxy.close();
    if (hasReady) rmSync(ready);
    if (hasCa) rmSync(ca);
  }
}

// Recompute the two database URLs from the claimed, private setup rather than
// accepting an arbitrary connection string from a test or its environment.
export function artifactObserverDb(env) {
  const settings = webSettings({
    OCW_ART_PROOF: env.OCW_ART_PROOF,
    PRIVATE_RUN_DIR: env.PRIVATE_RUN_DIR,
    OCW_E2E_ENV_FILE: env.OCW_E2E_ENV_FILE,
  });
  check(
    env.COMPOSE_PROJECT_NAME === settings.COMPOSE_PROJECT_NAME &&
      env.OCW_E2E_API_URL === `http://${loopback}:${settings.API_PORT}`,
  );
  for (const key of ["DATABASE_URL", "MIGRATE_SUPERUSER_URL"]) {
    const url = new URL(settings[key]);
    url.pathname = "/ocw_e2e";
    check(url.href === env[key]);
  }
  return env.MIGRATE_SUPERUSER_URL;
}

async function observeWeb(env, input) {
  checkLease(env);
  const connectionString = artifactObserverDb(env);
  const { observeArtifact } = await import("./artifact-observations.mjs");
  const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");
  const client = new Client({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 3000 });
  try {
    await client.connect();
    return await observeArtifact(client, input);
  } finally {
    await client.end();
  }
}

async function webPlaywright(env, args) {
  checkArtifactArgs("web", env, args);
  const root = env.PRIVATE_RUN_DIR;
  const build = createHash("sha256").update(readFileSync("apps/web/.next-e2e/BUILD_ID")).digest("hex");
  const ca = readProofFile(join(root, "proof", "ca.pem"));
  check(env.OCW_S3_PUBLIC_URL === readProofFile(join(root, "proof", "ready")));
  await withArtifactProof(
    "web",
    {
      ...env,
      OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
      OCW_E2E_ADMIN_PASSWORD: randomBytes(24).toString("hex"),
    },
    build,
    ca,
    async (child, identity) => {
      const selected = args.filter((arg) => arg.endsWith(".spec.ts"));
      const play = async () => {
        const worker = spawn(
          process.execPath,
          ["node_modules/@playwright/test/cli.js", "test", "-c", "e2e/playwright.config.ts", ...args],
          { cwd: repo, env: child, stdio: "ignore", timeout: 3600000 },
        );
        const [code] = await once(worker, "close");
        return code;
      };
      const needsObserver =
        !selected.length ||
        selected.some((file) =>
          ["e2e/tests/work-zone-artifacts.spec.ts", "e2e/tests/chat-work-zone.spec.ts"].includes(file),
        );
      const status = needsObserver
        ? await withArtifactObserver(child, (input) => observeWeb(env, input), play)
        : await play();
      const report = JSON.parse(readProofFile(join(root, "web-report.json")));
      const rows = report.suites[0].specs[0].tests;
      for (const [file, id] of Object.entries(webFiles)) {
        if (selected.length && !selected.includes(`e2e/tests/${file}.spec.ts`)) continue;
        for (const project of ["desktop", "mobile"])
          check(
            rows.some(
              (row) =>
                row.caseId === id &&
                row.projectName === project &&
                row.status === "expected" &&
                row.attempt === 1,
            ),
          );
      }
      check(
        status === 0 &&
          report.run === identity.run &&
          report.profile === "web" &&
          report.revision === identity.revision &&
          report.build === build &&
          report.setup === 1 &&
          report.cleanup === 1 &&
          report.first === null &&
          report.stats.expected > 1 &&
          report.stats.skipped === 0 &&
          report.stats.unexpected === 0 &&
          report.stats.flaky === 0,
      );
    },
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const env = process.env;
    const [mode, ...args] = process.argv.slice(2);
    if (["--serve", "--release", "--web"].includes(mode)) checkLease(env);
    if (mode === "--select") {
      // Inspect ordinary --cmd on stdin so its contents never enter a second process listing.
      if (env.OCW_ART_PROOF === undefined) args.push(readFileSync(0, "utf8"));
      checkArtifactArgs("web", env, args);
    } else if (mode === "--claim") {
      const settings = webSettings(env);
      claimArtifactRun(env.PRIVATE_RUN_DIR);
      unusedProject(settings.COMPOSE_PROJECT_NAME);
      unusedProject(settings.STORAGE_PROJECT);
      settings.OCW_ART_LEASE = randomBytes(16).toString("hex");
      writeFileSync(join(env.PRIVATE_RUN_DIR, "proof", "owner"), settings.OCW_ART_LEASE, {
        flag: "wx",
        mode: 0o600,
      });
      for (const [key, value] of Object.entries(settings)) process.stdout.write(`${key}=${value}\0`);
      process.stdout.write("complete\0");
    } else if (mode === "--release") {
      const root = env.PRIVATE_RUN_DIR;
      const proof = join(root, "proof");
      check(
        realpathSync(proof) === proof &&
          lstatSync(proof).uid === process.getuid() &&
          (lstatSync(proof).mode & 0o077) === 0,
      );
      rmSync(join(proof, "services"), { recursive: true, force: true });
      rmSync(join(proof, "owner"));
      const cleaned = Number(args[0] === "1" && readdirSync(proof).length === 0);
      writeFileSync(
        join(root, "web-cleanup.json"),
        JSON.stringify({ cleanup: cleaned, exit: Number(args[1]) }),
        { mode: 0o600, flag: "wx" },
      );
      check(cleaned === 1);
    } else if (mode === "--serve") await serve(env);
    else if (mode === "--web") await webPlaywright(env, args);
    else throw Error("Unknown fixture operation");
  } catch {
    process.stderr.write("Invalid isolated artifact fixture\n");
    process.exitCode = 1;
  }
}
