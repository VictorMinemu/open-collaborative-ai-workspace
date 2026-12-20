import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { type CountedTests, recordRun } from "./messaging-evidence";

// Do not print matcher values, URLs, snapshots, console or fixture errors.
export default class MessagingReporter implements Reporter {
  private failed = false;
  private started = Date.now();
  private counts: CountedTests = {
    desktop: { links: 0, inbox: 0, public: 0 },
    mobile: { links: 0, inbox: 0, public: 0 },
  };
  private passed = 0;
  private tests = 0;
  onTestBegin(test: TestCase) {
    this.tests++;
    process.stdout.write(
      `Messaging ${test.parent.project()?.name} · ${test.location.file.split("/").at(-1)}\n`,
    );
  }
  onTestEnd(test: TestCase, result: TestResult) {
    if (result.status === "passed") {
      const project = test.parent.project()?.name;
      const spec = /^messaging-(links|inbox|public)\.spec\.ts$/.exec(
        test.location.file.split("/").at(-1) ?? "",
      )?.[1];
      if (
        (project === "desktop" || project === "mobile") &&
        (spec === "links" || spec === "inbox" || spec === "public")
      )
        this.counts[project][spec]++;
      this.passed++;
      process.stdout.write("Passed\n");
      return;
    }
    const location = result.error?.location;
    const step = result.steps.filter((s) => s.category === "test.step" && s.error).at(-1);
    this.failed = true;
    const title = step?.title.match(/^[A-Za-z ]{1,64}$/)?.[0] ?? "fixture";
    process.stdout.write(
      `${result.status} · ${title} · ${location?.file.split("/").at(-1) ?? "spec"} line ${location?.line ?? test.location.line}\n`,
    );
  }
  onError() {
    this.failed = true;
    process.stdout.write("Messaging test setup failed\n");
  }
  async onEnd(result: FullResult) {
    process.stdout.write(`Messaging ${this.passed}/${this.tests} passed\n`);
    if (this.failed || this.passed !== this.tests || this.tests === 0 || result.status !== "passed")
      return { status: "failed" as const };
    if (this.tests === 10) {
      try {
        await recordRun(this.counts, this.started);
      } catch {
        process.stdout.write("Messaging review evidence incomplete\n");
        return { status: "failed" as const };
      }
    }
  }
}
