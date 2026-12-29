import { appendFileSync } from "node:fs";

/**
 * Vitest reporter for `pnpm verify`: one JSON line per finished test file, so its passes are kept even if the run is cut
 * short, and one `{ servers }` line with the ports of the run's shared test servers, so it can remove them then.
 */
export default class PassLog {
  #servers = new Set();

  onTestModuleQueued(testModule) {
    const file = process.env.OCW_VERIFY_PASS_LOG;
    if (!file) return;
    // Provided by scripts/vitest/integration-setup.ts, one entry per kind of server (`shareServers`).
    for (const [key, raw] of Object.entries(testModule.project.getProvidedContext())) {
      if (!/^ocwTest\w+Servers$/.test(key) || typeof raw !== "string" || this.#servers.has(raw)) continue;
      this.#servers.add(raw);
      const servers = JSON.parse(raw).servers.map((s) => s.port);
      appendFileSync(file, `${JSON.stringify({ servers })}\n`);
    }
  }

  onTestModuleEnd(testModule) {
    const file = process.env.OCW_VERIFY_PASS_LOG;
    if (!file) return;
    const states = new Set();
    for (const test of testModule.children.allTests()) states.add(test.result().state);
    const line = {
      name: testModule.moduleId,
      status: testModule.state() === "passed" && !states.has("failed") ? "passed" : "failed",
      assertionResults: [...states].map((status) => ({ status })),
    };
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  }
}
