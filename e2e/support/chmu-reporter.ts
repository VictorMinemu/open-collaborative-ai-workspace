import { appendFileSync, closeSync, constants, lstatSync, openSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { webCaseKey, webCases } from "./chmu-matrix";

// Do not forward assertion text, URLs, request payloads, raw attachments or worker output.
const keys = new Set(webCases().map(webCaseKey));
function measured(t: TestCase, r: TestResult) {
  const root = process.env.OCW_CHMU_EVIDENCE_ROOT,
    revision = process.env.OCW_CHMU_REVISION;
  if (!root || r.status !== "passed" || r.retry || r.errors.length || t.expectedStatus !== "passed") return;
  const rows = t.annotations.filter((a) => a.type === "chmu-case");
  if (!rows.length) return;
  const stat = lstatSync(root);
  if (
    !isAbsolute(root) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    !revision ||
    !/^[a-f0-9]{64}$/u.test(revision)
  )
    throw new Error("Expected a private reviewed evidence directory");
  const path = join(root, "web-cases.jsonl");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("Unexpected report type");
  const project = basename(t.location.file) === "smoke.e2e.ts" ? "electron" : t.parent.project()?.name;
  for (const row of rows) {
    const key = row.description;
    if (!key || !keys.has(key) || !project || !["desktop", "mobile", "electron"].includes(project))
      throw new Error("Unknown protected check");
    const fd = openSync(
      path,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      appendFileSync(
        fd,
        JSON.stringify({ key, project, revision, status: r.status, attempts: r.retry + 1 }) + "\n",
      );
    } finally {
      closeSync(fd);
    }
  }
}
export default class ProtectedReporter implements Reporter {
  printsToStdio() {
    return true;
  }
  onTestEnd(t: TestCase, r: TestResult) {
    measured(t, r);
    const loc = r.error?.location ?? r.steps.find((step) => step.error)?.location;
    const file = basename(t.location.file);
    // A timeout sometimes has no error location. Keep only the last numeric test step location.
    const line =
      loc?.line ??
      r.steps.filter((s) => s.location && basename(s.location.file) === file).at(-1)?.location?.line ??
      t.location.line;
    const frames = (r.error?.stack ?? "")
      .split("\n")
      .flatMap((line) => {
        const match = /\/(chmu-[a-z-]+(?:\.spec)?\.tsx?|smoke\.e2e\.ts):([0-9]+):[0-9]+/u.exec(line);
        return match ? [match[1] + "#" + match[2]] : [];
      })
      .slice(0, 6);
    const measurements = /(?:Agent bounds|Agent targets|Desktop windows|Agent focus) ([\d,.-]{1,192})/u.exec(
      r.error?.message ?? "",
    )?.[1];
    console.log(
      JSON.stringify({
        scenario: file,
        project: t.parent.project()?.name,
        status: r.status,
        line,
        ms: r.duration,
        ...(frames.length ? { frames } : {}),
        ...(measurements ? { measurements } : {}),
      }),
    );
  }
  onError() {
    console.log("Protected scenario setup failed");
  }
}
