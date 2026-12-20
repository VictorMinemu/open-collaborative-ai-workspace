import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // scripts/e2e-isolated.sh builds into `.next-e2e` so an e2e run never overwrites the demo's `.next`.
  distDir: process.env.OCW_NEXT_DIST_DIR || ".next",
  output: "standalone",
  ...(process.env.OCW_E2E_MESSAGING === "1" ? { experimental: { cpus: 2 } } : {}),
  // Trace files from the monorepo root so workspace packages end up in the standalone bundle.
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  // 07.25 D-29 (Pitfall 6): pdfjs-dist's optional native canvas is Node-only and never used by the browser viewer.
  // pnpm-workspace.yaml keeps it out of the install; this keeps it out of the standalone trace even if a future
  // install brings it back.
  outputFileTracingExcludes: { "*": ["**/@napi-rs/canvas*/**", "**/@napi-rs+canvas*/**"] },
  // Workspace packages export raw TypeScript (`exports: ./src/index.ts`).
  transpilePackages: ["@ocw/contracts", "@ocw/realtime-client"],
  poweredByHeader: false,
  reactStrictMode: true,
  // The floating dev badge sits on top of the user menu in the bottom-left corner.
  devIndicators: false,
};

export default nextConfig;
