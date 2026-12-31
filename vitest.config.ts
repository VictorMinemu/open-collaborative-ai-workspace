import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { integrationWorkers } from "./scripts/vitest/integration-workers.ts";
import { findIsolatedTestFiles } from "./scripts/vitest/isolated-files.mjs";
import { resolveProjectSplitMode } from "./scripts/vitest/project-split.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const isolated = findIsolatedTestFiles(ROOT);
const split = resolveProjectSplitMode();
const intWorkers = integrationWorkers();
// Helpers that tests build keep their folder leases apart from those of the app on this computer.
process.env.OCW_CHECKOUT_TEST_SPACE ??= "ocw-checkout-test-v1";

const webCommon = {
  // apps/web components rendered to static markup (renderToStaticMarkup, no DOM). Vite 8 transforms with
  // oxc; apps/web's tsconfig says `jsx: preserve` (Next compiles it), so the runtime is set here.
  oxc: { jsx: { runtime: "automatic" as const } },
  resolve: { alias: { "@": fileURLToPath(new URL("./apps/web", import.meta.url)) } },
};

export default defineConfig({
  test: {
    // A stray .only silently narrows `pnpm verify` to one test; refuse it everywhere, locally as in CI (D-08).
    allowOnly: false,
    // Transformed modules stay on disk between runs, keyed by their content: a second run skips that work.
    fsModuleCache: true,
    projects: [
      {
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "e2e/support/**/*.test.ts"],
          exclude: ["**/*.int.test.ts", "**/node_modules/**", ...(split.unit ? isolated.unit : [])],
          environment: "node",
          isolate: !split.unit,
          // Shared CI runners can take seconds for a file's first local HTTP/WebSocket round trip.
          testTimeout: 15_000,
        },
      },
      ...(split.unit && isolated.unit.length > 0
        ? [
            {
              test: {
                name: "unit-isolated",
                include: isolated.unit,
                environment: "node",
                isolate: true,
                testTimeout: 15_000,
              },
            },
          ]
        : []),
      {
        test: {
          name: "integration",
          include: ["packages/*/src/**/*.int.test.ts", "apps/*/src/**/*.int.test.ts"],
          exclude: ["**/node_modules/**"],
          environment: "node",
          // Integration files keep full module/process isolation so global instrumentations, singletons
          // and pooled clients never leak across files; cached passes stay strictly sound.
          isolate: true,
          testTimeout: 60_000,
          hookTimeout: 180_000,
          // Each worker slot gets one migrated PostgreSQL server and one Redis for the whole run: every file clones the
          // template database and empties the Redis (about 0.1 s) instead of starting containers and applying all
          // migrations (about 6 s).
          globalSetup: ["./scripts/vitest/integration-setup.ts"],
          maxWorkers: intWorkers,
          // A separate group, so this cap never limits the unit and web projects.
          sequence: { groupOrder: 1 },
        },
      },
      {
        ...webCommon,
        test: {
          name: "web",
          include: ["apps/web/**/*.test.{ts,tsx}"],
          exclude: ["**/node_modules/**", "apps/web/.next*/**", ...(split.web ? isolated.web : [])],
          environment: "node",
          isolate: !split.web,
        },
      },
      ...(split.web && isolated.web.length > 0
        ? [
            {
              ...webCommon,
              test: {
                name: "web-isolated",
                include: isolated.web,
                environment: "node",
                isolate: true,
              },
            },
          ]
        : []),
    ],
  },
});
