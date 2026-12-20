import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { miniAppPlan, type ProofCase, proofKey } from "./mini-app-proof";

/** The normal report can contain text, headers, URLs and screenshots.
 * Reduce it here, before persistence, even when a test fails. */
export default class MiniAppReporter implements Reporter {
  private readonly entry = [...miniAppPlan("run"), ...miniAppPlan("regressions")].find(
    (e) => proofKey(e) === process.env.OCW_MINI_APP_PROOF_KEY,
  );
  private readonly controls = new Set<string>();
  private readonly cases: ProofCase[] = [];
  private readonly root = resolve(import.meta.dirname, "../..");
  private readonly started = Date.now();
  private count = 0;
  private failed = false;
  private electron = false;
  printsToStdio() {
    return false;
  }
  onBegin(config: FullConfig, suite: Suite) {
    this.count = suite.allTests().length;
    this.electron = config.rootDir === join(this.root, "apps/desktop/e2e");
    this.failed =
      !this.entry || !this.count || config.workers !== 1 || config.projects.some((p) => p.retries !== 0);
  }
  onError() {
    this.failed = true;
  }
  onTestEnd(test: TestCase, result: TestResult) {
    const entry = this.entry;
    const project = test.parent.project();
    if (!entry || !project) {
      this.failed = true;
      return;
    }
    const setup = project.name === "setup";
    const name = setup ? "setup" : entry.spec;
    const path = join(
      this.root,
      this.electron ? "apps/desktop/e2e/mini-app.e2e.ts" : "e2e/tests/" + name + ".spec.ts",
    );
    const expected = this.electron ? "electron" : setup ? "setup" : entry.project;
    if (
      path !== test.location.file ||
      (this.electron ? "electron" : project.name) !== expected ||
      test.results.length !== 1
    )
      this.failed = true;
    if (!setup && !this.electron) {
      const v = project.use.viewport;
      const desktop = entry.project === "desktop";
      if (!v || v.width !== (desktop ? 1440 : 390) || v.height !== (desktop ? 900 : 844)) this.failed = true;
    }
    const otherViewport =
      entry.viewport > 0 &&
      result.status === "skipped" &&
      (entry.project === "desktop" ? /^(mobile|390):/ : /^(desktop|tracer):/).test(test.title);
    if (!otherViewport && (result.status !== "passed" || test.expectedStatus !== "passed"))
      this.failed = true;
    const notes = result.annotations.filter((a) => a.type === "mini-app-control");
    if (!setup && entry.controls.length > 0 && notes.length !== 1) this.failed = true;
    for (const annotation of notes) {
      if (annotation.description && entry.controls.includes(annotation.description))
        this.controls.add(annotation.description);
      else this.failed = true;
    }
    const attachments = result.attachments.filter((a) => a.path || a.contentType !== "text/plain");
    this.cases.push({
      name,
      id: createHash("sha256").update(test.id).digest("hex"),
      status: otherViewport ? "viewport" : "passed",
      retry: result.retry,
      assets: attachments.length,
    });
    if (this.failed)
      process.stderr.write(
        "Mini app proof did not pass at " +
          name +
          " line " +
          (result.error?.location?.line ?? test.location.line) +
          " (" +
          result.status +
          ").\n",
      );
  }
  async onEnd(result: FullResult) {
    const dir = process.env.OCW_MINI_APP_RESULT_DIR;
    const entry = this.entry;
    if (!entry || !dir || this.failed || this.cases.length !== this.count || result.status !== "passed")
      return { status: "failed" as const };
    const web = readFileSync(join(this.root, "apps/web/.next-e2e/BUILD_ID"), "utf8").trim();
    if (!/^[a-zA-Z0-9_-]{4,128}$/.test(web)) return { status: "failed" as const };
    const receipt = {
      web,
      started: this.started,
      finished: Date.now(),
      proof: this.cases,
      controls: [...this.controls],
    };
    writeFileSync(join(dir, this.electron ? "native.json" : "browser.json"), JSON.stringify(receipt), {
      mode: 0o600,
      flag: "wx",
    });
  }
}
