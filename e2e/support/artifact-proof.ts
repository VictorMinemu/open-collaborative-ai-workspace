import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { FullResult, Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";

export type ArtifactProfile = "web" | "desktop" | "compose";
const checkout = realpathSync(resolve(import.meta.dirname, "../.."));
const privateNames =
  /work-zone-artifacts|chat-work-zone|artifact-workspace|scenario[-_ ]?a\b|\bB5\b|\bAI[-_ ]+return\b/iu;
export const privateWebFiles = /[/\\](?:work-zone-artifacts|chat-work-zone)\.spec\.ts$/u;
export const privateDesktopFile = /[/\\]artifact-workspace\.e2e\.ts$/u;
export const webFiles = {
  "work-zone-artifacts": "artifacts",
  "chat-work-zone": "chat",
  "work-zone-policy": "policy",
  "work-zone-visibility": "visibility",
  "work-zone": "work-zone",
  "agent-cards": "cards",
  "ai-chat-multiplayer-day": "multiplayer",
} as const;
export const composeFiles = {
  "scenario-a": "A",
  "scenario-b": "B",
  "agent-consult": "consult",
  automations: "automations",
} as const;
export const artifactComposeMatch = new RegExp(
  `[/\\\\]e2e[/\\\\]compose[/\\\\](?:${Object.keys(composeFiles).join("|")})\\.spec\\.ts$`,
  "u",
);
export const artifactWebMatch = new RegExp(
  `[/\\\\]e2e[/\\\\]tests[/\\\\](?:${Object.keys(webFiles).join("|")})\\.spec\\.ts$`,
  "u",
);

function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("A fresh isolated artifact proof is required");
}

function checkRoot(dir: string) {
  const stat = lstatSync(dir);
  requireProof(
    isAbsolute(dir) &&
      realpathSync(dir) === dir &&
      dir !== checkout &&
      !dir.startsWith(checkout + sep) &&
      stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o777) === 0o700,
  );
}

/** The runner claims an empty, private location once, before starting any fixture. */
export function claimArtifactRun(dir: string) {
  requireProof(
    isAbsolute(dir) && dir === resolve(dir) && dir !== checkout && !dir.startsWith(checkout + sep),
  );
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    requireProof(realpathSync(resolve(dir, "..")) === resolve(dir, ".."));
    mkdirSync(dir, { mode: 0o700 });
  }
  checkRoot(dir);
  requireProof(readdirSync(dir).length === 0);
  mkdirSync(join(dir, "proof"), { mode: 0o700 });
}

export function readProofFile(file: string) {
  const st = lstatSync(file);
  requireProof(
    st.isFile() &&
      st.nlink === 1 &&
      st.uid === process.getuid?.() &&
      (st.mode & 0o077) === 0 &&
      st.size <= 1024 * 1024,
  );
  return readFileSync(file, "utf8");
}

function validMode(env: NodeJS.ProcessEnv) {
  requireProof(
    env.OCW_ART_PROOF === "1" &&
      ![
        "OCW_KEYS_PRIVATE",
        "OCW_CHMU_EVIDENCE",
        "OCW_MINI_APP_PROOF_KEY",
        "OCW_E2E_MESSAGING",
        "OCW_HEADLESS_ROOT",
        "OCW_E2E_PACKAGED_FOLDERS",
        "OCW_E2E_SCREENSHOT_DIR",
        "OCW_E2E_SCREENSHOT_SPECS",
        "OCW_E2E_JSON_REPORT",
        "OCW_E2E_OUTPUT_DIR",
        "PWDEBUG",
        "DEBUG",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "PLAYWRIGHT_LAST_RUN_OUTPUT_FILE",
        "PLAYWRIGHT_HTML_REPORT",
        "PLAYWRIGHT_JSON_OUTPUT_NAME",
        "PLAYWRIGHT_JSON_OUTPUT_FILE",
        "PLAYWRIGHT_BLOB_OUTPUT_FILE",
        "PLAYWRIGHT_JUNIT_OUTPUT_FILE",
        "PW_TEST_HTML_REPORT_OPEN",
        "PW_TEST_REPORTER",
        "PW_TEST_SOURCE_TRANSFORM",
      ].some((k) => env[k] !== undefined),
  );
}

function loopback(input: string | undefined, tls: boolean) {
  const prefix = tls ? /^https:\/\/(?:localhost|127\.0\.0\.1):\d{4,5}$/u : /^http:\/\/127\.0\.0\.1:\d{4,5}$/u;
  requireProof(input && prefix.test(input));
  const url = new URL(input);
  requireProof(url.origin === input && Number(url.port) >= 1024);
}

function scope(profile: ArtifactProfile, env: NodeJS.ProcessEnv) {
  validMode(env);
  const root = env.PRIVATE_RUN_DIR;
  const run = env.OCW_ART_RUN,
    revision = env.OCW_ART_REVISION,
    build = env.OCW_ART_BUILD;
  const pin = env.OCW_ART_PIN;
  requireProof(
    root &&
      ["web", "desktop", "compose"].includes(profile) &&
      profile === env.OCW_ART_PROFILE &&
      run &&
      /^[a-f0-9]{32}$/u.test(run) &&
      revision &&
      build &&
      [revision, build].every((d) => /^[a-f0-9]{64}$/u.test(d)) &&
      pin &&
      /^[a-zA-Z0-9+/]{43}=$/u.test(pin),
  );
  checkRoot(root);
  const proof = join(root, "proof");
  checkRoot(proof);
  const ca = join(proof, "ca.pem");
  requireProof(env.NODE_EXTRA_CA_CERTS === ca);
  loopback(env.OCW_E2E_API_URL, profile !== "web");
  loopback(env.OCW_E2E_BASE_URL, profile !== "web");
  loopback(env.OCW_S3_PUBLIC_URL, true);
  // Only encrypted payloads use the private Compose hop. No customer keys go to Garage.
  requireProof(
    profile === "web"
      ? env.OCW_E2E_API_URL !== env.OCW_E2E_BASE_URL &&
          env.OCW_S3_ENDPOINT === env.OCW_S3_PUBLIC_URL &&
          env.OCW_CELL_TOKEN
      : env.OCW_E2E_API_URL === env.OCW_E2E_BASE_URL &&
          env.OCW_E2E_BASE_URL === env.OCW_S3_PUBLIC_URL &&
          env.OCW_S3_ENDPOINT === "http://garage:3900",
  );
  requireProof(
    env.OCW_SETUP_TOKEN?.trim() &&
      !env.OCW_SETUP_TOKEN.startsWith("openbao://") &&
      /^[a-z0-9._-]+@ocw\.test$/iu.test(env.OCW_E2E_ADMIN_EMAIL ?? "") &&
      env.OCW_E2E_ADMIN_PASSWORD?.trim(),
  );
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        readProofFile(ca),
        pin,
        root,
        profile,
        run,
        revision,
        build,
        env.OCW_E2E_API_URL,
        env.OCW_E2E_BASE_URL,
        env.OCW_S3_ENDPOINT,
        env.OCW_S3_PUBLIC_URL,
        env.OCW_SETUP_TOKEN,
        env.OCW_E2E_ADMIN_EMAIL,
        env.OCW_E2E_ADMIN_PASSWORD,
        env.OCW_CELL_TOKEN,
      ]),
    )
    .digest("hex");
  return { root, run, profile, revision, build, pin, binding, file: join(proof, `${profile}.json`) };
}

/** Called by the fixture launcher only after the live TLS check. Never persist credentials. */
export function issueArtifactProof(profile: ArtifactProfile, env: NodeJS.ProcessEnv) {
  const { binding, file } = scope(profile, env);
  writeFileSync(file, JSON.stringify({ binding, started: Date.now(), issuer: process.pid }), {
    flag: "wx",
    mode: 0o600,
  });
}

export function assertArtifactProof(profile: ArtifactProfile, env: NodeJS.ProcessEnv = process.env) {
  try {
    const { binding, file, ...identity } = scope(profile, env);
    const receipt = JSON.parse(readProofFile(file));
    const age = Date.now() - receipt.started;
    requireProof(
      receipt.binding === binding && Number.isSafeInteger(receipt.started) && age >= 0 && age < 3_600_000,
    );
    requireProof(Number.isSafeInteger(receipt.issuer) && receipt.issuer > 1);
    process.kill(receipt.issuer, 0);
    return identity;
  } catch {
    throw new Error("Invalid or expired artifact runner receipt");
  }
}

export function checkArtifactArgs(profile: ArtifactProfile, env: NodeJS.ProcessEnv, args: string[]) {
  if (env.OCW_ART_PROOF === undefined) {
    requireProof(
      !env.OCW_ART_PROFILE &&
        !env.OCW_ART_RUN &&
        !args.some((arg) => privateNames.test(arg) || (profile === "compose" && /\breturn\b/iu.test(arg))),
    );
    return false;
  }
  validMode(env);
  requireProof(args.includes("--project=desktop") === args.includes("--project=mobile"));
  const config =
    profile === "compose"
      ? "e2e/playwright.compose.config.ts"
      : profile === "web"
        ? "e2e/playwright.config.ts"
        : "apps/desktop/e2e/playwright.config.ts";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-c" || arg === "--config") {
      requireProof(args[++i] === config);
      continue;
    }
    requireProof(
      arg &&
        ([
          "--workers=1",
          "--trace=off",
          "--retries=0",
          `--output=${join(env.PRIVATE_RUN_DIR ?? "", profile)}`,
        ].includes(arg) ||
          (profile === "web" &&
            (["--project=desktop", "--project=mobile"].includes(arg) ||
              Object.keys(webFiles).some((stem) => arg === `e2e/tests/${stem}.spec.ts`))) ||
          (profile === "desktop" && arg === "apps/desktop/e2e/artifact-workspace.e2e.ts")),
    );
  }
  return true;
}

export function artifactOptions(
  profile: ArtifactProfile,
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
) {
  const at = argv.indexOf("test");
  if (!checkArtifactArgs(profile, env, at === -1 ? [] : argv.slice(at + 1))) return undefined;
  const { root, pin } = assertArtifactProof(profile, env);
  const outputDir = join(root, profile);
  if (at !== -1) {
    requireProof(
      !lstatSync(outputDir, { throwIfNoEntry: false }) &&
        !lstatSync(join(root, `${profile}-report.json`), { throwIfNoEntry: false }),
    );
  }
  env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
  return {
    outputDir,
    preserveOutput: "never" as const,
    workers: 1,
    retries: 0,
    forbidOnly: true,
    reporter: [[join(import.meta.dirname, "artifact-proof.ts")]] as [[string]],
    use: {
      baseURL: env.OCW_E2E_BASE_URL,
      trace: "off" as const,
      screenshot: "off" as const,
      video: "off" as const,
      // Pin the preverified, ephemeral leaf in this Chromium process alone.
      ignoreHTTPSErrors: false,
      launchOptions: {
        args: [
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
          `--ignore-certificate-errors-spki-list=${pin}`,
        ],
      },
    },
  };
}

function caseId(file: string) {
  const name = file.replaceAll("\\", "/");
  if (name.endsWith("/e2e/tests/setup.spec.ts")) return "setup";
  if (name.endsWith("/apps/desktop/e2e/artifact-workspace.e2e.ts")) return "electron";
  if (name.endsWith("/e2e/tests/attachments-api.spec.ts")) return "attachments";
  for (const [stem, id] of Object.entries(composeFiles))
    if (name.endsWith(`/e2e/compose/${stem}.spec.ts`)) return id;
  for (const [stem, id] of Object.entries(webFiles))
    if (name.endsWith(`/e2e/tests/${stem}.spec.ts`)) return id;
  return undefined;
}

function number(value: number | undefined) {
  return value && Number.isFinite(value) && value > 0 && value < 1e9 ? Math.round(value) : 0;
}
function count(steps: TestStep[]): number {
  return steps.reduce((n, s) => n + 1 + count(s.steps), 0);
}

type Failure = { projectName: string; caseId: string; code: number; ms: number };
type Row = {
  projectName: string;
  caseId: string;
  steps: number;
  ms: number;
  attempt: number;
  status: "expected" | "skipped" | "unexpected" | "flaky";
  markers?: string[];
  locations?: number[];
};

// Only failing reports carry these coordinates. Slot zero is the current spec.
// The other slots follow this fixed list. No text from an error reaches the file.
const helpers = [
  "artifact-browser",
  "launch-browser",
  "artifact-actors",
  "artifact-receipts",
  "artifact-pause",
  "artifact-desktop",
  "scenario-a",
  "scenario-b",
  "work-zone-projects",
  "work-zone-device",
  "actors",
  "work-zone",
  "artifact-proof",
] as const;
function failureLocations(test: TestCase, result: TestResult) {
  const locations = new Set<number>();
  const spec = test.location.file;
  const support = spec.includes(`${sep}apps${sep}desktop${sep}e2e${sep}`)
    ? join(checkout, "e2e", "support")
    : resolve(spec, "../../support");
  const paths = [spec, ...helpers.map((stem) => join(support, stem + ".ts"))];
  function add(slot: number, line: number) {
    if (locations.size < 8 && slot >= 0 && Number.isSafeInteger(line) && line > 0 && line < 100000)
      locations.add(slot * 100000 + line);
  }
  const error = result.error;
  if (error?.location) add(paths.indexOf(error.location.file), error.location.line);
  for (const frame of error?.stack?.split("\n") ?? []) {
    if (!/^\s+at /u.test(frame)) continue;
    for (const [slot, path] of paths.entries()) {
      const start = frame.lastIndexOf(path + ":");
      if (start < 0) continue;
      const hit = /^(\d{1,5}):\d{1,6}\)?$/u.exec(frame.slice(start + path.length + 1));
      if (hit) add(slot, Number(hit[1]));
    }
  }
  function step(s: TestStep) {
    if (!s.error) return;
    for (const child of s.steps) step(child);
    if (s.location) add(paths.indexOf(s.location.file), s.location.line);
  }
  for (const s of result.steps) step(s);
  return [...locations];
}

function publish(file: string, data: unknown) {
  const part = `${file}.part`;
  writeFileSync(part, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
  try {
    linkSync(part, file);
  } finally {
    unlinkSync(part);
  }
}

/** Never serialize a test title, exception, argument, console line, URL, header or attachment. */
export default class ArtifactReporter implements Reporter {
  private readonly proof = assertArtifactProof(process.env.OCW_ART_PROFILE as ArtifactProfile);
  private readonly tests: Row[] = [];
  private first?: Failure;
  private ioFailed = false;

  printsToStdio() {
    return true;
  }

  private fail(first: Failure) {
    if (this.first) return;
    this.first = first;
    try {
      checkRoot(this.proof.root);
      publish(join(this.proof.root, `${this.proof.profile}-first.json`), first);
    } catch {
      this.ioFailed = true;
    }
  }
  onError() {
    this.fail({ caseId: "setup", projectName: "setup", code: 0, ms: 0 });
  }
  onTestEnd(t: TestCase, r: TestResult) {
    const id = caseId(t.location.file);
    const project = this.proof.profile === "desktop" ? "electron" : t.parent.project()?.name;
    if (!id || !project || !["desktop", "mobile", "electron", "setup"].includes(project)) {
      this.onError();
      return;
    }
    const ms = number(r.duration);
    const markers = r.annotations
      .filter((a) => a.type === "artifact-case")
      .map((a) => (a.description === "B5" ? "B5" : a.description === "return" ? "return" : ""));
    // These annotations belong to the original B test before its existing teardown.
    const markersOk =
      id === "B"
        ? markers.length === 2 && markers[0] === "B5" && markers[1] === "return"
        : markers.length === 0;
    const bad =
      !markersOk ||
      r.status !== "passed" ||
      r.errors.length > 0 ||
      t.expectedStatus !== "passed" ||
      r.attachments.length > 0;
    const status = r.status === "skipped" ? "skipped" : bad ? "unexpected" : r.retry ? "flaky" : "expected";
    if (status !== "expected") {
      const line =
        r.error?.location?.line ??
        r.steps.find((s) => s.error)?.location?.line ??
        Number(r.annotations.find((a) => a.type === "private-line")?.description);
      this.fail({ caseId: id, projectName: project, code: number(line), ms });
    }
    this.tests.push({
      projectName: project,
      caseId: id,
      ms,
      steps: count(r.steps),
      ...(bad ? { locations: failureLocations(t, r) } : {}),
      ...(id === "B" ? { markers: markers.filter(Boolean) } : {}),
      attempt: number(r.retry) + 1,
      status,
    });
  }

  async onExit() {
    // Playwright appends .last-run.json after custom reporters finish onEnd.
    const { root, profile } = this.proof;
    try {
      checkRoot(root);
      rmSync(join(root, profile), { recursive: true, force: true });
    } catch {
      checkRoot(root);
      rmSync(join(root, `${profile}-report.json`), { force: true });
    }
  }

  async onEnd(result: FullResult) {
    const { root, profile, run, revision, build } = this.proof;
    const stats = { expected: 0, unexpected: 0, skipped: 0, flaky: 0, duration: number(result.duration) };
    for (const t of this.tests) stats[t.status]++;
    const setup =
      profile === "desktop"
        ? Number(stats.expected > 0)
        : this.tests.filter(
            (t) => t.caseId === "setup" && t.projectName === "setup" && t.status === "expected",
          ).length;
    const passed =
      result.status === "passed" && setup === 1 && stats.expected > 0 && !this.first && !this.ioFailed;
    try {
      assertArtifactProof(profile);
      rmSync(join(root, profile), { recursive: true, force: true });
      publish(join(root, `${profile}-report.json`), {
        profile,
        run,
        revision,
        build,
        stats,
        setup,
        cleanup: Number(passed),
        first: this.first ?? null,
        suites: [{ specs: [{ tests: this.tests }] }],
      });
      if (passed) return;
    } catch {
      // Reporter exceptions can be swallowed by Playwright. Return failure explicitly.
    }
    return { status: "failed" as const };
  }
}
