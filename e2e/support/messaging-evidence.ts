import { createHash } from "node:crypto";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertMessagingRun, evidenceName, stems } from "./messaging-control";

const views = ["desktop", "mobile"] as const;
const themes = ["light", "dark"] as const;
export const reviewNames = stems.flatMap((stem) =>
  views.flatMap((view) => themes.map((theme) => evidenceName(stem, view, theme))),
);
const counts = { links: 1, inbox: 1, public: 3 };
const required = { desktop: counts, mobile: counts };
export type CountedTests = Record<"desktop" | "mobile", typeof counts>;
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const hex = /^[0-9a-f]{64}$/;
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete or unsafe messaging evidence");
}
function exactKeys(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  verify(
    !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      isDeepStrictEqual(Object.keys(value).sort(), [...names].sort()),
  );
}
export function redactedState(bytes: Buffer) {
  verify(
    bytes.length >= 2500 &&
      bytes.length <= 4_000_000 &&
      bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a",
  );
  let offset = 8,
    seen = false,
    done = false;
  while (offset < bytes.length) {
    verify(!done && offset + 12 <= bytes.length);
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (offset === 8) {
      verify(type === "IHDR" && size === 13);
      const w = bytes.readUInt32BE(16),
        h = bytes.readUInt32BE(20);
      verify(w >= 100 && h >= 32 && w <= 1440 && h <= 4096);
    } else if (type === "IDAT") seen = true;
    else {
      // Reject textual chunks, EXIF, profiles, animation and trailing data.
      verify(type === "IEND" && size === 0 && seen);
      done = true;
    }
    offset += size + 12;
  }
  verify(done && offset === bytes.length);
  return sha(bytes);
}
type Receipt = { run: string; tests: CountedTests; images: Record<string, string> };
export function validateRuns(runs: unknown[]): asserts runs is Receipt[] {
  verify(runs.length === 2);
  const ids = new Set<string>();
  for (const row of runs) {
    exactKeys(row, ["run", "tests", "images"]);
    verify(isDeepStrictEqual(row.tests, required) && typeof row.run === "string" && hex.test(row.run));
    ids.add(row.run);
    exactKeys(row.images, reviewNames);
    for (const value of Object.values(row.images)) verify(typeof value === "string" && hex.test(value));
  }
  verify(ids.size === 2);
}
async function privateFile(dir: string, name: string, after = 0) {
  const path = join(dir, name);
  const file = await lstat(path);
  verify(
    file.isFile() &&
      file.nlink === 1 &&
      (file.mode & 0o077) === 0 &&
      file.mtimeMs >= after &&
      file.size <= 4_000_000,
  );
  return readFile(path);
}
async function images(dir: string, after = 0) {
  const values: Record<string, string> = {};
  for (const name of reviewNames) values[name] = redactedState(await privateFile(dir, name, after));
  return values;
}
export async function recordRun(tests: CountedTests, started: number) {
  assertMessagingRun(process.env);
  const dir = process.env.OCW_MESSAGING_EVIDENCE_DIR;
  const id = process.env.OCW_E2E_MESSAGING_RUN;
  verify(dir && id && isDeepStrictEqual(tests, required));
  const receipt = { run: sha(id), tests, images: await images(dir, started) };
  await writeFile(join(dir, "run-" + receipt.run + ".json"), JSON.stringify(receipt) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}
const expectedBroker = {
  accounts: 2,
  controllers: 2,
  scopedNetworks: 2,
  inspected: true,
  productionImage: true,
  pinnedOffline: true,
  recovered: true,
  pendingWriteFenced: true,
  localRevocation: true,
  orphanCleaned: true,
  controllerLost: true,
  controlTls: true,
  deniedDirect: true,
  deniedRedirect: true,
  deniedSibling: true,
  deniedPlatform: true,
  deniedAlternate: true,
  noDecisionLog: true,
  noWorkers: true,
};
const expectedCell = {
  isolated: true,
  installed: true,
  authenticated: true,
  internalCanary: true,
  publicLeaks: 0,
  calls: 1,
  usage: 1,
  submissions: 1,
  replay: true,
  stopped: true,
  offline: true,
  lostResponse: true,
  noTools: true,
  noSession: true,
};
export async function verifyProof(dir: string) {
  const parent = await lstat(dir);
  verify(parent.isDirectory() && (parent.mode & 0o077) === 0);
  const names = await readdir(dir);
  const json = async (name: string): Promise<unknown> =>
    JSON.parse((await privateFile(dir, name)).toString("utf8"));
  const records = names.filter((n) => /^run-[0-9a-f]{64}\.json$/.test(n));
  const whitelist = new Set([...reviewNames, ...records, "cell.json", "broker.json", "review.json"]);
  verify(names.every((n) => whitelist.has(n)));
  const runs = [];
  for (const name of records) {
    const row = await json(name);
    exactKeys(row, ["run", "tests", "images"]);
    verify(name === "run-" + row.run + ".json");
    runs.push({ row, time: (await lstat(join(dir, name))).mtimeMs });
  }
  const latest = runs
    .sort((a, b) => b.time - a.time)
    .slice(0, 2)
    .map((r) => r.row);
  validateRuns(latest);
  const primary = await images(dir);
  verify(isDeepStrictEqual(latest[0]?.images, primary));
  for (const stem of stems)
    for (const view of views)
      verify(primary[evidenceName(stem, view, "light")] !== primary[evidenceName(stem, view, "dark")]);
  verify(isDeepStrictEqual(await json("broker.json"), expectedBroker));
  verify(isDeepStrictEqual(await json("cell.json"), expectedCell));
  verify(
    isDeepStrictEqual(await json("review.json"), {
      run: latest[0]?.run,
      focus: true,
      reflow: true,
      contrast: true,
      privacy: true,
    }),
  );
  return {
    runs: latest.length,
    images: reviewNames.length,
    tests: latest.length * views.length * Object.values(counts).reduce((sum, value) => sum + value, 0),
    workers: expectedBroker.accounts,
    calls: expectedCell.calls,
    settled: expectedCell.usage,
    submissions: expectedCell.submissions,
  };
}
