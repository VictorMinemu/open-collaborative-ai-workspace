// Automatically classifies test files that mutate globals, environment, timers or module state
// so Vitest keeps `isolate: true` for them while running clean files with `isolate: false`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", ".turbo", ".cache", "coverage", ".git"]);

// Any test file matching this predicate stays in an isolated worker (`isolate: true`).
export const ISOLATION_PATTERN = new RegExp(
  [
    String.raw`\bvi\.(?:mock|doMock|resetModules|stubEnv|stubGlobal|useFakeTimers|setSystemTime|setConfig)\s*\(`,
    String.raw`\b(?:process\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*=|delete\s+process\.env\b)`,
    String.raw`\b(?:globalThis(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*=|delete\s+globalThis\b)`,
    String.raw`\bprocess\.chdir\s*\(`,
    String.raw`\bvi\.spyOn\s*\(\s*(?:process|globalThis|global|Date|console)\b`,
    String.raw`\b(?:registerAccountFileCustody|registerPairingAuthority|registerServiceControlProvider|testControlHost|setDefaultCACertificates|setGlobalDispatcher)\s*\(`,
    String.raw`(?:@opentelemetry/sdk-|@fastify/otel|\b(?:NodeSDK|FastifyOtelInstrumentation|setGlobalTracerProvider|setGlobalMeterProvider|diagnostics_channel)\b)`,
  ].join("|"),
);

export function fileNeedsIsolation(source) {
  return ISOLATION_PATTERN.test(source);
}

function walkTests(root, relDir, matchFn, out) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".next")) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkTests(root, rel, matchFn, out);
    } else if (entry.isFile() && matchFn(rel)) {
      if (fileNeedsIsolation(readFileSync(join(root, rel), "utf8"))) {
        out.push(rel);
      }
    }
  }
}

/**
 * Scans workspace test files and returns the repo-relative lists that require `isolate: true`,
 * grouped by project (`unit`, `web`, `integration`).
 */
export function findIsolatedTestFiles(root) {
  const unit = [];
  const web = [];
  const integration = [];

  for (const top of ["packages", "apps"]) {
    const absTop = join(root, top);
    if (!existsSync(absTop)) continue;
    for (const entry of readdirSync(absTop, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      if (top === "apps" && entry.name === "web") {
        walkTests(root, "apps/web", (r) => /\.test\.tsx?$/.test(r), web);
        continue;
      }
      const srcDir = `${top}/${entry.name}/src`;
      walkTests(root, srcDir, (r) => r.endsWith(".int.test.ts"), integration);
      walkTests(root, srcDir, (r) => r.endsWith(".test.ts") && !r.endsWith(".int.test.ts"), unit);
    }
  }
  walkTests(root, "e2e/support", (r) => r.endsWith(".test.ts"), unit);

  unit.sort();
  web.sort();
  integration.sort();
  return { unit, web, integration };
}
