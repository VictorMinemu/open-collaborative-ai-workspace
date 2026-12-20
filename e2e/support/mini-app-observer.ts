import type { Page } from "@playwright/test";

/** Record directive classes only. CSP reports themselves may include signed URLs. */
export async function observeMiniAppPolicy(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.defineProperty(window, "miniAppPolicyChecks", { value: seen });
    document.addEventListener("securitypolicyviolation", (e) => {
      seen.push(e.effectiveDirective);
    });
  });
  return () =>
    page.evaluate(
      () =>
        (window as Window & { miniAppPolicyChecks?: string[] }).miniAppPolicyChecks?.slice() ?? [
          "missing observer",
        ],
    );
}

import { createServer } from "node:http";

export function privacyObserver(canaries: readonly string[]) {
  if (!canaries.length || canaries.some((c) => !c) || new Set(canaries).size !== canaries.length)
    throw new Error("Expected distinct controls.");
  const counts = { authorized: 0, history: 0, projected: 0, storage: 0, logs: 0, audit: 0, network: 0 };
  const proven = new Set<number>();
  return {
    inspect(surface: keyof typeof counts, content: string) {
      for (const [i, value] of canaries.entries())
        if (content.includes(value)) {
          if (surface === "authorized") proven.add(i);
          else counts[surface]++;
        }
    },
    summary() {
      if (proven.size !== canaries.length) throw new Error("Missing positive control.");
      return { ...counts, authorized: proven.size };
    },
  };
}

/** Local control requests are affirmative evidence that a zero count is meaningful.
 * Never retain request URLs, headers, bodies or client addresses. */
export async function isolationListener() {
  let unexpected = 0,
    controls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/control") controls++;
    else unexpected++;
    req.resume();
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const local = server.address();
  if (!local || typeof local === "string") throw new Error("Missing a loopback listener.");
  const origin = "http://127.0.0.1:" + local.port;
  return {
    origin,
    async check() {
      const before = controls;
      const response = await fetch(origin + "/control", {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      return { reachable: response.status === 204 && controls > before, unexpected };
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
