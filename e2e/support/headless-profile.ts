import type { SpawnSyncReturns } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

function localOrigin(url: string | undefined) {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(url)) return false;
  const origin = new URL(url);
  return origin.origin === url && Number(origin.port) >= 1024;
}

/** The private shell runner creates the root before Playwright cleans output. */
export function headlessOutput(env: NodeJS.ProcessEnv) {
  try {
    const root = env.OCW_HEADLESS_ROOT;
    if (
      root &&
      isAbsolute(root) &&
      /^ocw-headless-proof\.[a-zA-Z0-9]{6}$/.test(basename(root)) &&
      realpathSync(root) === root &&
      env.OCW_KEYS_PRIVATE === "1" &&
      /^ocw-headless-proof-\d+$/.test(env.PROOF_CONTAINER ?? "") &&
      localOrigin(env.OCW_E2E_API_URL) &&
      localOrigin(env.OCW_E2E_BASE_URL) &&
      env.OCW_E2E_BASE_URL !== env.OCW_E2E_API_URL
    ) {
      const stat = lstatSync(root);
      const output = join(root, "results");
      const previous = lstatSync(output, { throwIfNoEntry: false });
      if (
        stat.isDirectory() &&
        (stat.mode & 0o077) === 0 &&
        stat.uid === process.getuid?.() &&
        (!previous || (previous.isDirectory() && previous.uid === stat.uid && (previous.mode & 0o077) === 0))
      )
        return output;
    }
  } catch {
    /* Never report the supplied paths or URLs. */
  }
  throw new Error("Private headless run required");
}

export const GUEST_OUTPUT_LIMIT = 1024;
export function guestResult(
  child: Pick<SpawnSyncReturns<Buffer>, "status" | "signal" | "error" | "stdout" | "stderr">,
) {
  if (
    child.error ||
    child.signal ||
    child.status === null ||
    !child.stdout ||
    !child.stderr ||
    child.stdout.length + child.stderr.length > GUEST_OUTPUT_LIMIT
  )
    throw new Error("Incomplete guest command");
  return { code: child.status, output: child.stdout.toString(), diagnostic: child.stderr.toString() };
}

export function unpairedGuest(files: ReturnType<typeof guestResult>, calls: ReturnType<typeof guestResult>) {
  return (
    files.code === 0 &&
    !files.output &&
    !files.diagnostic &&
    calls.code === 0 &&
    calls.output === "0\n200" &&
    !calls.diagnostic
  );
}

export function classifySetup(code: number | null, diagnostic: string, output = "") {
  return code === 1 &&
    output === "" &&
    diagnostic ===
      "A protected device key is required. Unlock the key store or contact your service administrator.\n"
    ? "provider-unavailable"
    : "failed";
}

// The test records the refusal before teardown. Only the reporter can attest
// that both cases and their hooks finished. Neither file alone is sufficient.
type Evidence = "provider-unavailable" | "reporter-clean";
const bytes = Buffer.from("1\n");

export function recordHeadlessEvidence(env: NodeJS.ProcessEnv, name: Evidence) {
  try {
    writeFileSync(join(dirname(headlessOutput(env)), name), bytes, { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error("Private proof evidence unavailable");
  }
}

function exactFile(root: string, name: Evidence | ".last-run.json") {
  const expected =
    name === ".last-run.json"
      ? Buffer.from(JSON.stringify({ status: "passed", failedTests: [] }, null, 2))
      : bytes;
  const file = join(root, name);
  const before = lstatSync(file);
  if (!before.isFile()) return false;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const content = Buffer.alloc(expected.length + 1);
    return (
      stat.isFile() &&
      stat.dev === before.dev &&
      stat.ino === before.ino &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o7777) === 0o600 &&
      stat.size === expected.length &&
      readSync(fd, content) === expected.length &&
      content.subarray(0, expected.length).equals(expected)
    );
  } finally {
    closeSync(fd);
  }
}

export function headlessEvidenceValid(env: NodeJS.ProcessEnv, phase: "before" | "after") {
  try {
    const output = headlessOutput(env);
    const root = dirname(output);
    const entries = readdirSync(root);
    if (phase === "before") return entries.every((name) => name === "proof");
    // Playwright may retain its last-run metadata even with preserveOutput set to never.
    if (
      entries.includes("results") &&
      !readdirSync(output).every((name) => name === ".last-run.json" && exactFile(output, name))
    )
      return false;
    return (
      entries.every((name) =>
        ["proof", "results", "provider-unavailable", "reporter-clean"].includes(name),
      ) &&
      exactFile(root, "provider-unavailable") &&
      exactFile(root, "reporter-clean")
    );
  } catch {
    return false;
  }
}
