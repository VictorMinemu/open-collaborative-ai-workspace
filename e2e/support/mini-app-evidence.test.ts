import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  assertMiniAppSetup,
  checkMiniAppProof,
  miniAppPlan,
  miniAppScreens,
  type ProofCase,
  type ProofInvocation,
  type ProofScreen,
  validateInvocation,
} from "./mini-app-proof";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const build = hash("local web bundle");
const now = Date.now();
function run(entry = miniAppPlan("run")[0]!): ProofInvocation {
  const { spec, profile, project, cases, viewport, controls } = entry;
  const one = (name: string, identity: string): ProofCase => ({
    name,
    id: hash(identity),
    status: "passed",
    retry: 0,
    assets: 0,
  });
  return {
    spec,
    profile,
    project,
    runId: randomUUID(),
    build,
    started: now - 1000,
    finished: now - 20,
    status: "passed",
    fresh: true,
    discovered: cases + 1,
    controls: [...controls],
    proof: [
      one("setup", "setup"),
      ...Array.from({ length: cases }, (_, i) => ({
        ...one(spec, String(i)),
        status: i < viewport ? ("viewport" as const) : ("passed" as const),
      })),
    ],
  };
}
function all() {
  const reports = [...miniAppPlan("run"), ...miniAppPlan("regressions")].map((e) => run(e));
  const screens = miniAppScreens().map(
    ({ name, width, height, spec, project }): ProofScreen => ({
      name,
      width,
      height,
      sha: hash(name),
      reviewed: true,
      runId: reports.find((r) => r.spec === spec && r.project === project && r.profile !== "missing")!.runId,
    }),
  );
  return { build, now, reports, screens };
}

it("requires both live removal and removal during initial subscription", () => {
  const rt = miniAppPlan("regressions").find(
    (entry) => entry.spec === "realtime-access" && entry.project === "desktop",
  );
  if (!rt) throw new Error("Missing desktop access check");
  expect(rt.cases).toBe(2);
  const full = run(rt);
  expect(() => validateInvocation(full, rt, build, now)).not.toThrow();
  expect(() =>
    validateInvocation({ ...full, proof: full.proof.slice(0, 2), discovered: 2 }, rt, build, now),
  ).toThrow(/discovery/);
});

it("accounts for four distinct, reviewed PNGs per state and all isolated profiles", () => {
  const input = all();
  expect(input.screens).toHaveLength(96);
  expect(new Set(input.screens.map((s) => s.name)).size).toEqual(96);
  expect(input.reports.filter((r) => r.profile === "enabled")).toHaveLength(4);
  expect(input.reports.filter((r) => r.profile === "missing")).toHaveLength(2);
  expect(input.reports.filter((r) => r.profile === "native")).toHaveLength(1);
  expect(input.reports.filter((r) => r.profile === "legacy")).toHaveLength(24);
  expect(() => checkMiniAppProof(input)).not.toThrow();
  for (const screens of [[], input.screens.slice(1), [...input.screens, input.screens[0]!]])
    expect(() => checkMiniAppProof({ ...input, screens })).toThrow();
  for (const change of [
    { sha: input.screens[1]!.sha },
    { name: "other.png" },
    { width: 3900 },
    { reviewed: false },
    { runId: randomUUID() },
  ])
    expect(() =>
      checkMiniAppProof({
        ...input,
        screens: [{ ...input.screens[0]!, ...change }, ...input.screens.slice(1)],
      }),
    ).toThrow();
  for (const reports of [
    [],
    input.reports.slice(1),
    input.reports.slice(0, -1),
    input.reports.filter((r) => r.project !== "mobile"),
  ])
    expect(() => checkMiniAppProof({ ...input, reports })).toThrow();
});

it("fails closed on interrupted, skipped, stale, setup-only, incomplete and non-sanitized results", () => {
  const r = run();
  const entry = miniAppPlan("run")[0]!;
  expect(() => validateInvocation(r, entry, build, now)).not.toThrow();
  for (const change of [
    { status: "interrupted" },
    { started: now + 1000 },
    { build: hash("prior") },
    { profile: "legacy" },
    { fresh: false },
    { discovered: 0 },
    { controls: [] },
    { proof: [] },
    { proof: r.proof.slice(0, 1) },
    { headers: "nonce-unsafe" },
    { trace: "test.zip" },
    { spec: "../other" },
  ])
    expect(() => validateInvocation({ ...r, ...change }, entry, build, now)).toThrow();
  for (const change of [
    { status: "skipped" },
    { assets: 1 },
    { retry: 1 },
    { id: r.proof[0]!.id },
    { name: "../x" },
    { url: "p#fragment" },
  ])
    expect(() =>
      validateInvocation(
        { ...r, proof: [r.proof[0], { ...r.proof[1], ...change }, ...r.proof.slice(2)] },
        entry,
        build,
        now,
      ),
    ).toThrow();
  const prior = miniAppPlan("regressions").find((e) => e.spec === "board-manage" && e.project === "desktop")!;
  const active = run(prior);
  const proof = active.proof;
  expect(() =>
    validateInvocation({ ...active, proof, discovered: proof.length }, prior, build, now),
  ).not.toThrow();
  expect(() =>
    validateInvocation(
      { ...active, proof: [active.proof[0], proof.at(-1)], discovered: 2 },
      prior,
      build,
      now,
    ),
  ).toThrow();
});

it("checks the reserved compose project and numeric loopback ports before invoking the reset harness", () => {
  const name = "ocw-mini-apps-0737-suite";
  const env = {
    COMPOSE_PROJECT_NAME: name,
    OCW_E2E_STORAGE_PROJECT: name + "-storage",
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
  const config = {
    COMPOSE_PROJECT_NAME: name,
    OCW_POSTGRES_PORT: "6702",
    OCW_REDIS_PORT: "6703",
    REDIS_URL: "redis://localhost:6703",
    ...Object.fromEntries(
      ["DATABASE_URL", "AUTH_DATABASE_URL", "MIGRATE_SUPERUSER_URL", "MIGRATOR_DATABASE_URL"].map((k) => [
        k,
        "postgresql://localhost:6702/ocw",
      ]),
    ),
  };
  expect(() => assertMiniAppSetup(env, config)).not.toThrow();
  for (const change of [
    { COMPOSE_PROJECT_NAME: "ocw" },
    { OCW_E2E_STORAGE_PROJECT: "shared" },
    { OCW_E2E_TEI_PORT: "6900" },
    { OCW_APP_PUBLIC_ENABLED: "on" },
    { OCW_APP_VIEWER_ORIGIN: "http://localhost:6790" },
    { OCW_E2E_API_HOST: "0.0.0.0" },
  ])
    expect(() => assertMiniAppSetup({ ...env, ...change }, config)).toThrow();
  for (const change of [
    { DATABASE_URL: "postgresql://other:6702/ocw" },
    { REDIS_URL: "redis://localhost:6379" },
    { OCW_APP_VIEWER_ORIGIN: "" },
    { OCW_POSTGRES_PORT: "5432" },
  ])
    expect(() => assertMiniAppSetup(env, { ...config, ...change })).toThrow();
});
