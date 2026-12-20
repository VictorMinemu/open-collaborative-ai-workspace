import { basename } from "node:path";
import type { FullResult, Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import { recordHeadlessEvidence } from "./headless-profile.ts";

// Never echo worker output, assertions, annotations, attachments or stack traces.
export default class HeadlessReporter implements Reporter {
  private passed = 0;
  private failed = false;
  private ended = false;
  printsToStdio() {
    return true;
  }
  onError() {
    this.failed = true;
  }
  onStdOut() {
    this.failed = true;
  }
  onStdErr() {
    this.failed = true;
  }
  onStepEnd(_test: TestCase, _result: TestResult, step: TestStep) {
    if (step.error || step.attachments.length) this.failed = true;
  }
  onTestEnd(test: TestCase, result: TestResult) {
    const project = test.parent.project();
    const expected =
      this.passed === 0 ? ["setup", "setup.spec.ts"] : ["headless", "headless-server.proof.ts"];
    if (
      this.passed >= 2 ||
      !project ||
      project.name !== expected[0] ||
      basename(test.location.file) !== expected[1] ||
      project.retries !== 0 ||
      project.use.trace !== "off" ||
      project.use.video !== "off" ||
      project.use.screenshot !== "off" ||
      test.expectedStatus !== "passed" ||
      result.status !== "passed" ||
      result.retry !== 0 ||
      result.error ||
      result.errors.length ||
      result.attachments.length ||
      result.stdout.length ||
      result.stderr.length
    )
      this.failed = true;
    else this.passed++;
  }
  async onEnd(result: FullResult) {
    if (this.failed || this.ended || result.status !== "passed" || this.passed !== 2) {
      this.failed = true;
      return { status: "failed" as const };
    }
    this.ended = true;
  }
  async onExit() {
    // A missing reporter or an exception while finalizing must fail the controller
    // even when the Playwright process itself returns zero.
    if (this.ended && !this.failed) recordHeadlessEvidence(process.env, "reporter-clean");
  }
}
