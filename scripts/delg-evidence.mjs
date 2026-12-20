#!/usr/bin/env node
// Use this as a local Playwright reporter with the list reporter for the six
// explicitly selected delg- specs. Pass the same *external* directory to this
// script after adding checks.json (only positive local suite counters).
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { caseName, checkedImage, requiredCases, verifyInventory } from "../e2e/support/delg-evidence.ts";

const path = fileURLToPath(import.meta.url);
const root = realpathSync(dirname(dirname(path)));
function directory(value) {
  if (!value || !isAbsolute(value)) throw new Error("Specify an absolute external review directory.");
  const dir = realpathSync(value),
    rel = relative(root, dir);
  if (!rel.startsWith("../") && !rel.startsWith("..\\"))
    throw new Error("Evidence must remain outside the repository.");
  return dir;
}
function fail() {
  throw new Error("Unrecognized or partial local evidence. No captures were uploaded.");
}
function load(path, size) {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size < 1 || entry.size > size) fail();
  return readFileSync(path);
}
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    fail();
  }
}
export function verifyDelegationEvidence(dir) {
  const target = directory(dir);
  const contents = new Set(readdirSync(target));
  for (const extra of ["captures.jsonl", "run.json", "checks.json"]) if (!contents.delete(extra)) fail();
  const report = parse(load(join(target, "run.json"), 32768).toString());
  const local = parse(load(join(target, "checks.json"), 8192).toString());
  const cases = load(join(target, "captures.jsonl"), 131072).toString().trimEnd().split("\n").map(parse);
  const inventory = { ...report, local, cases };
  if ("local" in report || "cases" in report) fail();
  const captures = verifyInventory(inventory);
  for (const c of captures) {
    const file = `${caseName(c)}.png`,
      path = join(target, file);
    if (!contents.delete(file)) fail();
    checkedImage(c, load(path, 32 * 1024 * 1024), Math.floor(lstatSync(path).mtimeMs), inventory);
  }
  // No archives, traces, screenshots, unknown sidecars or binary report payloads.
  if (contents.size > 0) fail();
  const sum = (rows) => rows.reduce((value, row) => value + row.passed, 0);
  return {
    images: captures.length,
    states: captures.length / 4,
    projects: 2,
    browserTests: sum(report.tests),
    localChecks: sum(local),
  };
}

const features = new Set(requiredCases.map((item) => item.feature));
function group(test) {
  const match = /^delg-([a-z]+)\.spec\.ts$/u.exec(basename(test.location.file));
  const name = test.parent.project()?.name;
  if (!match || !features.has(match[1]) || (name !== "mobile" && name !== "desktop")) return null;
  return `${match[1]}/${name === "mobile" ? 390 : 1440}`;
}
/** An allowlisted reporter: never retain titles, stack traces, steps, URLs,
 * credentials, sources or attachments. The CLI validates the completed file. */
export default class LocalReview {
  counts = new Map();
  pending = new Set();
  safe = true;
  onBegin(config, suite) {
    this.start = Date.now();
    const target = process.env.OCW_E2E_SCREENSHOT_DIR;
    if (!target || !isAbsolute(target)) fail();
    mkdirSync(target, { recursive: true });
    this.dir = directory(target);
    if (
      readdirSync(this.dir).length !== 0 ||
      config.workers !== 1 ||
      config.shard ||
      config.updateSnapshots === "all"
    )
      fail();
    for (const test of suite.allTests()) {
      if (test.parent.project()?.name === "setup") continue;
      const key = group(test);
      if (!key || test.expectedStatus !== "passed" || test.retries !== 0 || this.pending.has(test.id)) fail();
      this.pending.add(test.id);
      this.counts.set(key, { key, passed: 0, skipped: 0, failed: 0 });
    }
    if (!this.pending.size) fail();
  }
  onTestEnd(test, result) {
    if (result.status !== "passed" || result.errors.length || result.attachments.length || result.retry)
      this.safe = false;
    if (test.parent.project()?.name === "setup") return;
    const counters = this.counts.get(group(test));
    if (!counters || !this.pending.delete(test.id)) {
      this.safe = false;
      return;
    }
    const key = result.status === "skipped" ? "skipped" : result.status === "passed" ? "passed" : "failed";
    counters[key]++;
  }
  onError() {
    this.safe = false;
  }
  onEnd(result) {
    if (!this.dir || !this.start) return { status: "failed" };
    const status = this.safe && !this.pending.size && result.status === "passed" ? "passed" : "failed";
    const report = { status, start: this.start, end: Date.now(), tests: [...this.counts.values()] };
    writeFileSync(join(this.dir, "run.json"), JSON.stringify(report), { mode: 0o600, flag: "wx" });
    return { status };
  }
}
if (process.argv[1] && resolve(process.argv[1]) === path) {
  try {
    if (process.argv.length !== 3) fail();
    console.log(JSON.stringify(verifyDelegationEvidence(process.argv[2])));
  } catch {
    console.error(
      "Review incomplete. Check the external directory, inventory, suite results, viewport records and PNGs.",
    );
    process.exitCode = 1;
  }
}
