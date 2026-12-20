import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import type { Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import { helperPosition, privateStep } from "./keys-private";

function sourcePosition(test: TestCase, step: TestStep) {
  const location = step.location;
  return location?.file === test.location.file
    ? privateStep({ location }, basename(test.location.file))
    : helperPosition(location);
}

export default class PrivateReporter implements Reporter {
  private readonly outcomes: {
    project: string;
    spec: string;
    passed: boolean;
    assertions: number;
    permitted: number;
    refused: number;
    ordinal: number;
    line: number;
    step: number;
  }[] = [];
  private readonly assertions = new WeakMap<TestResult, number>();
  private readonly steps = new WeakMap<TestResult, number>();
  private readonly firstFailedAssertion = new WeakMap<TestResult, number>();
  private readonly firstFailedStep = new WeakMap<TestResult, number>();
  onStepBegin(test: TestCase, result: TestResult, step: TestStep) {
    // A Playwright timeout may have no stack. Retain the checked source
    // coordinate before an operation begins, never its title or arguments.
    const at = sourcePosition(test, step);
    if (at) this.steps.set(result, at);
  }
  onStepEnd(test: TestCase, result: TestResult, step: TestStep) {
    if (step.category === "expect" && !step.error)
      this.assertions.set(result, (this.assertions.get(result) ?? 0) + 1);
    if (!step.error) return;
    const at = sourcePosition(test, step);
    if (!at) return;
    // A soft assertion can fail while the end of the test and its hooks
    // continue. The wrapping hook can also fail at a different source line.
    if (step.category === "expect" && !this.firstFailedAssertion.has(result))
      this.firstFailedAssertion.set(result, at);
    if (!this.firstFailedStep.has(result)) this.firstFailedStep.set(result, at);
  }
  printsToStdio() {
    return true;
  }
  onTestEnd(test: TestCase, result: TestResult) {
    const project = test.parent.project()?.name ?? "";
    const spec = basename(test.location.file);
    if (
      !/^[a-z-]+\.spec\.ts$/.test(spec) ||
      !["desktop", "mobile", "setup", "private-control"].includes(project)
    )
      throw new Error("Unexpected private test");
    this.outcomes.push({
      project,
      spec,
      ordinal: this.outcomes.length + 1,
      line: test.location.line,
      step:
        this.firstFailedAssertion.get(result) ||
        Number(result.annotations.find((a) => a.type === "private-line")?.description) ||
        this.firstFailedStep.get(result) ||
        this.steps.get(result) ||
        0,
      assertions: this.assertions.get(result) ?? 0,
      permitted: result.annotations.filter((a) => a.type === "private-permitted").length,
      refused: result.annotations.filter((a) => a.type === "private-refused").length,
      passed: result.status === "passed" && !result.attachments.length && result.retry === 0,
    });
  }
  onEnd() {
    const file = process.env.OCW_KEYS_RESULTS;
    if (!file) throw new Error("No private result destination");
    writeFileSync(file, JSON.stringify(this.outcomes), { flag: "wx", mode: 0o600 });
  }
}
