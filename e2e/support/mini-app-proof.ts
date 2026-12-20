/** Static coverage contract from 07.37 UI §7 and validation V10.
 * Keep the runner independent from Playwright worker state. */
const viewports = { desktop: [1440, 900], mobile: [390, 844] } as const;
type Project = keyof typeof viewports | "electron";
type Profile = "active" | "off" | "enabled" | "missing" | "tls" | "native" | "legacy";
type Setup = Readonly<Record<string, string | undefined>>;
export type ProofPlan = {
  spec: string;
  project: Project;
  profile: Profile;
  cases: number;
  viewport: number;
  controls: readonly string[];
};
export type ProofCase = {
  name: string;
  id: string;
  status: "passed" | "viewport";
  retry: number;
  assets: number;
};
export type ProofInvocation = Pick<ProofPlan, "spec" | "project" | "profile"> & {
  build: string;
  runId: string;
  started: number;
  finished: number;
  status: "passed";
  fresh: true;
  discovered: number;
  proof: ProofCase[];
  controls: string[];
};
export type ProofScreen = {
  name: string;
  width: number;
  height: number;
  sha: string;
  reviewed: boolean;
  runId: string;
};
const browserSpecs = [
  ["isolation", 3, "active", ["credentialless", "sample-data"], ["setup-check", "sample-form"]],
  ["host-csp", 1, "active", ["nonce-policy"], []],
  ["tls", 1, "tls", ["peer-trust"], []],
  [
    "inspection",
    3,
    "active",
    ["inspected-release", "unsupported-input"],
    ["draft-card", "private-preview", "review-impact", "published", "inspection", "empty"],
  ],
  [
    "data",
    5,
    "active",
    ["ordered-cas", "quota-boundary", "personal-scope"],
    ["save-confirm", "conflict", "quota"],
  ],
  ["releases", 2, "active", ["live-review"], ["stale-review", "recovery"]],
  ["revocation", 2, "active", ["revoked-replay"], ["board-revoked"]],
  ["sharing", 2, "active", ["overlap-retired"], ["share-preview", "grant-revoked"]],
  ["public-off", 1, "off", ["member-only"], []],
  ["public", 2, "enabled", ["snapshot-retired"], ["public-copy"]],
  ["submit", 4, "enabled", ["one-receipt", "revoked-submit", "anonymous-cap"], ["public-form", "submitted"]],
  ["bridge", 1, "active", ["listener-and-policy"], []],
  ["replies", 2, "active", ["inert-history"], ["question", "page", "widget", "version-changed", "offline"]],
] as const;
const legacySpecs = {
  account: 4,
  "agent-cards": 2,
  "ai-chat-signin": 3,
  "approvals-journey": 2,
  "approval-cards": 8,
  "approval-policies": 8,
  "tool-approvals": 5,
  "board-agents": 1,
  "board-channels": 6,
  "board-live": 4,
  "board-manage": 8,
  chat: 1,
  attachments: 2,
  dictation: 3,
  files: 11,
  "file-actions": 10,
  "file-viewers": 10,
  "realtime-access": 2,
  "skill-card": 6,
  "skill-review": 3,
  search: 4,
  "theme-contrast": 2,
};
export function miniAppPlan(group: "run" | "regressions") {
  const plan: ProofPlan[] = [];
  if (group === "regressions") {
    for (const [spec, cases] of Object.entries(legacySpecs)) {
      const board = spec === "board-channels" || spec === "board-manage";
      plan.push({
        spec,
        project: "desktop",
        profile: "legacy",
        cases,
        viewport: board ? 2 : 0,
        controls: [],
      });
      if (board) plan.push({ spec, project: "mobile", profile: "legacy", cases, viewport: 3, controls: [] });
    }
  } else {
    for (const project of ["desktop", "mobile"] as const) {
      for (const [stem, cases, profile, controls] of browserSpecs)
        plan.push({ spec: "mini-app-" + stem, project, profile, cases, viewport: 0, controls });
      plan.push({
        spec: "mini-app-isolation",
        project,
        profile: "missing",
        cases: 3,
        viewport: 0,
        controls: ["no-viewer"],
      });
    }
    plan.push({
      spec: "mini-app",
      project: "electron",
      profile: "native",
      cases: 2,
      viewport: 0,
      controls: ["local-fixture", "native-retired"],
    });
  }
  return plan;
}
export function miniAppScreens() {
  const screens: Array<Pick<ProofPlan, "spec" | "project"> & Pick<ProofScreen, "name" | "width" | "height">> =
    [];
  for (const [stem, , , , states] of browserSpecs)
    for (const state of states)
      for (const project of ["desktop", "mobile"] as const)
        for (const suffix of ["", "-dark"]) {
          const [width, height] = viewports[project];
          screens.push({
            spec: "mini-app-" + stem,
            project,
            width,
            height,
            name: "0737-" + state + "-" + width + suffix + ".png",
          });
        }
  return screens;
}
function requireFact(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error("Missing or invalid mini app evidence (" + what + ").");
}

export function assertMiniAppSetup(env: Setup, config: Setup) {
  const project = env.COMPOSE_PROJECT_NAME;
  requireFact(
    project &&
      /^ocw-mini-apps-0737(?:-[a-z0-9]{1,16})?$/.test(project) &&
      project === config.COMPOSE_PROJECT_NAME,
    "project",
  );
  requireFact(env.OCW_E2E_STORAGE_PROJECT === project + "-storage", "storage project");
  const reserved = {
    OCW_E2E_API_PORT: "6790",
    OCW_E2E_WEB_PORT: "6789",
    OCW_E2E_FAKE_PORT: "6791",
    OCW_E2E_STORAGE_PORT: "6792",
    OCW_E2E_SANDBOX_PORT: "6793",
    OCW_E2E_TEI_PORT: "6796",
    OCW_APP_VIEWER_ORIGIN: "http://viewer.localhost:6790",
    OCW_APP_PUBLIC_ORIGIN: "http://public.localhost:6790",
    OCW_APP_PUBLIC_ENABLED: "off",
  };
  for (const [key, value] of Object.entries(reserved))
    requireFact(env[key] === value && !(key in config), "profile");
  for (const target of [config, env]) {
    requireFact(!target.OCW_E2E_API_HOST || target.OCW_E2E_API_HOST === "127.0.0.1", "listener");
    for (const key of [
      "OCW_E2E_MAIL",
      "OCW_E2E_CLAWHUB_URL",
      "OCW_PRESIDIO_URL",
      "OCW_HOME",
      "ELECTRON_OVERRIDE_DIST_PATH",
      "NODE_TLS_REJECT_UNAUTHORIZED",
    ])
      requireFact(!target[key], "unexpected override");
  }
  requireFact(config.OCW_POSTGRES_PORT === "6702" && config.OCW_REDIS_PORT === "6703", "service ports");
  for (const key of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "MIGRATOR_DATABASE_URL",
    "REDIS_URL",
  ]) {
    let endpoint: URL | undefined;
    try {
      endpoint = new URL(config[key] ?? "");
    } catch {
      /* Never include a connection string in a diagnostic. */
    }
    const redis = key === "REDIS_URL";
    requireFact(
      endpoint &&
        (endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1") &&
        !endpoint.search &&
        !endpoint.hash &&
        (redis
          ? endpoint.protocol === "redis:" &&
            endpoint.port === "6703" &&
            ["", "/", "/0"].includes(endpoint.pathname)
          : ["postgres:", "postgresql:"].includes(endpoint.protocol) &&
            endpoint.port === "6702" &&
            endpoint.pathname === "/ocw"),
      "local data store",
    );
  }
}
const hash = /^[a-f0-9]{64}$/;
const id = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
function record(value: unknown, keys: string) {
  requireFact(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(" ") === keys.split(" ").sort().join(" "),
    "fields",
  );
}

export function validateInvocation(
  value: unknown,
  entry: ProofPlan,
  build: string,
  now: number,
): asserts value is ProofInvocation {
  record(value, "spec profile project runId build started finished status fresh discovered proof controls");
  const r = value as ProofInvocation;
  requireFact(
    r.spec === entry.spec && r.project === entry.project && r.profile === entry.profile,
    "spec or profile",
  );
  requireFact(
    typeof r.runId === "string" && id.test(r.runId) && hash.test(build) && r.build === build,
    "build",
  );
  requireFact(
    Number.isSafeInteger(r.started) &&
      Number.isSafeInteger(r.finished) &&
      r.started > 0 &&
      r.started <= r.finished &&
      r.finished <= now,
    "time",
  );
  requireFact(
    r.status === "passed" &&
      r.fresh === true &&
      r.discovered === entry.cases + 1 &&
      Array.isArray(r.proof) &&
      r.proof.length === r.discovered,
    "discovery",
  );
  requireFact(
    Array.isArray(r.controls) &&
      r.controls.every((item) => typeof item === "string") &&
      JSON.stringify([...r.controls].sort()) === JSON.stringify([...entry.controls].sort()),
    "control",
  );
  let skipped = 0;
  const seen = new Set<string>();
  for (const [index, test] of r.proof.entries()) {
    record(test, "name id status retry assets");
    requireFact(
      test.name === (index === 0 ? "setup" : entry.spec) &&
        typeof test.id === "string" &&
        hash.test(test.id) &&
        !seen.has(test.id),
      "case",
    );
    seen.add(test.id);
    if (index > 0 && test.status === "viewport") skipped++;
    else requireFact(test.status === "passed", "result");
    requireFact(test.retry === 0 && test.assets === 0, "retry or trace");
  }
  requireFact(skipped === entry.viewport && entry.cases > skipped, "executed cases");
}

export const proofKey = (r: Pick<ProofPlan, "spec" | "project" | "profile">) =>
  [r.spec, r.project, r.profile].join("-");
export function checkMiniAppProof(input: {
  build: string;
  now: number;
  reports: ProofInvocation[];
  screens: ProofScreen[];
}) {
  const plan = [...miniAppPlan("run"), ...miniAppPlan("regressions")];
  const screens = miniAppScreens();
  requireFact(
    input.reports.length === plan.length && input.screens.length === 96 && screens.length === 96,
    "coverage",
  );
  const runs = new Set<string>();
  const expected = new Map(plan.map((e) => [proofKey(e), e]));
  const byRun = new Map<string, ProofInvocation>();
  for (const report of input.reports) {
    const key = proofKey(report);
    const entry = expected.get(key);
    requireFact(entry, "missing or duplicate spec");
    validateInvocation(report, entry, input.build, input.now);
    requireFact(!runs.has(report.runId), "reused run");
    runs.add(report.runId);
    byRun.set(report.runId, report);
    expected.delete(key);
  }
  const captures = new Map(screens.map((s) => [s.name, s]));
  const hashes = new Set<string>();
  for (const screen of input.screens) {
    record(screen, "name width height sha reviewed runId");
    const spec = captures.get(screen.name);
    const run = byRun.get(screen.runId);
    requireFact(
      run && run.profile !== "missing" && spec && spec.project === run.project && spec.spec === run.spec,
      "capture owner",
    );
    requireFact(
      screen.width === spec.width && screen.height === spec.height && screen.reviewed === true,
      "viewport or review",
    );
    requireFact(
      typeof screen.sha === "string" && hash.test(screen.sha) && !hashes.has(screen.sha),
      "image digest",
    );
    hashes.add(screen.sha);
    captures.delete(screen.name);
  }
}
