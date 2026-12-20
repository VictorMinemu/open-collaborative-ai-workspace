import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const helper = () => import(new URL("../../e2e/support/desktop-continuity.ts", import.meta.url).href);
const adapters = ["claude-code", "codex"] as const;

function trace(runtime: (typeof adapters)[number]) {
  const session = randomUUID(),
    waiting = randomUUID(),
    approval = randomUUID(),
    first = randomUUID(),
    follow = randomUUID(),
    denied = randomUUID();
  const head = "a".repeat(40);
  const start = {
    pid: 41,
    instance: randomUUID(),
    device: randomUUID(),
    session,
    waiting,
    approval,
    mode: "plan",
    base: head,
  };
  return {
    runtime,
    start,
    restored: { ...start },
    head: "b".repeat(40),
    status: "running",
    approval: "pending",
    inventory: [waiting, session],
    prior: [
      { sessionId: session, localSeq: 4 },
      { sessionId: waiting, localSeq: 3 },
    ],
    resumed: [
      { sessionId: waiting, localSeq: 3 },
      { sessionId: session, localSeq: 4 },
    ],
    competing: { choices: ["copy", "retry", "cancel"], copied: true, originalLaunches: 1, copyLaunches: 1 },
    queue: [first, denied, follow],
    executed: [first, follow],
    completed: [first, follow],
    acknowledged: 2,
    seq: [1, 3, 4, 6],
    rejected: denied,
    retired: { memberDenied: true, deviceDenied: true, staleDispatches: 0, cachedCommands: 0 },
  };
}

it.each(adapters)(
  "compares the authorized %s checkout, queue and power observations without exporting identifiers",
  async (runtime) => {
    const { compareContinuity } = await helper();
    const sample = trace(runtime);
    expect(compareContinuity(sample)).toEqual({
      runtime,
      writers: 1,
      copies: 1,
      completed: 2,
      rejected: 1,
      approvals: 1,
    });
    for (const change of [
      { head: sample.start.base },
      { status: "failed" },
      { approval: "expired" },
      { inventory: [sample.start.session, sample.start.session] },
      { prior: [] },
      { resumed: [{ sessionId: sample.start.session, localSeq: 5 }, sample.resumed[0]] },
      { competing: { ...sample.competing, originalLaunches: 2 } },
      { competing: { ...sample.competing, copied: false } },
      { seq: [1, 1] },
      { seq: [2, 1] },
      { acknowledged: 1 },
      { executed: sample.queue },
      { completed: sample.completed.slice().reverse() },
      { rejected: sample.completed[0] },
      { retired: { ...sample.retired, cachedCommands: 1 } },
      { retired: { ...sample.retired, staleDispatches: 1 } },
      { retired: { ...sample.retired, memberDenied: false } },
      { retired: { ...sample.retired, deviceDenied: false } },
      { debug: "private-fixture" },
    ])
      expect(() => compareContinuity({ ...sample, ...change })).toThrow("Desktop continuity unavailable");
    for (const field of Object.keys(sample.start))
      expect(() =>
        compareContinuity({
          ...sample,
          restored: { ...sample.start, [field]: field === "pid" ? 42 : randomUUID() },
        }),
      ).toThrow("Desktop continuity unavailable");
  },
);

it("uses private development Electron and keeps injected power separate from installed proof", async () => {
  const spec = readFileSync(new URL("../../e2e/desktop-continuity.e2e.ts", import.meta.url), "utf8");
  expect(spec).toContain("OCW_DEVELOPMENT_TEST_ROOT");
  expect(spec).toContain("app.isPackaged");
  expect(spec).toContain("OCW_PACKAGE_TEST_ROOT");
  expect(spec).not.toContain("workspaceApplication(");
  expect(spec).toContain("OCW_CHMU_EVIDENCE");
  expect(spec).toContain("pickFolder(");
  expect(spec).toContain("installedSignIn(");
  expect(spec).toContain("compareContinuity(");
  for (const forbidden of [
    "--no-sandbox",
    "--inspect",
    "--remote-debugging",
    "launchPersistentContext",
    "observeInstalled(",
    "OCW_PROOF_ENTRY",
  ])
    expect(spec).not.toContain(forbidden);
});
