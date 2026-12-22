import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { integrationWorkers } from "./scripts/vitest/integration-workers.ts";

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
          exclude: ["**/*.int.test.ts", "**/node_modules/**"],
          environment: "node",
          // Shared CI runners can take seconds for a file's first local HTTP/WebSocket round trip.
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: "integration",
          include: ["packages/*/src/**/*.int.test.ts", "apps/*/src/**/*.int.test.ts"],
          environment: "node",
          testTimeout: 60_000,
          hookTimeout: 180_000,
          // Each worker slot gets one migrated PostgreSQL server and one Redis for the whole run: every file clones the
          // template database and empties the Redis (about 0.1 s) instead of starting containers and applying all
          // migrations (about 6 s). Files still run in their own worker process, alone on their slot's servers; a
          // bounded number run at once. OCW_INTEGRATION_WORKERS=1 restores the serial order; OCW_TEST_PG_DEDICATED=1
          // containers per file.
          globalSetup: ["./scripts/vitest/integration-setup.ts"],
          maxWorkers: integrationWorkers(),
          // A separate group, so this cap never limits the unit and web projects.
          sequence: { groupOrder: 1 },
        },
      },
      {
        // apps/web components rendered to static markup (renderToStaticMarkup, no DOM). Vite 8 transforms with
        // oxc; apps/web's tsconfig says `jsx: preserve` (Next compiles it), so the runtime is set here.
        oxc: { jsx: { runtime: "automatic" } },
        resolve: { alias: { "@": fileURLToPath(new URL("./apps/web", import.meta.url)) } },
        test: {
          name: "web",
          include: ["apps/web/**/*.test.{ts,tsx}"],
          exclude: ["**/node_modules/**", "apps/web/.next*/**"],
          environment: "node",
        },
      },
    ],
  },
});
