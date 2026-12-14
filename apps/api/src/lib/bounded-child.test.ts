import { describe, expect, it } from "vitest";
import { runBoundedChild } from "./bounded-child";

const fixture = (name: string) =>
  new URL(`../modules/artifact/extract/fixtures/${name}-worker.mjs`, import.meta.url);
const options = { heapMb: 128, rssMb: 256, ms: 4_000, addressSpaceMb: 4096 };
const input = Buffer.from("only stdin");

describe("bounded parser process", () => {
  it("supplies no environment, host filesystem, code generation, IPC or child access", async () => {
    const result = await runBoundedChild(fixture("probe"), input, options);
    expect(result.kind).toBe("answer");
    if (result.kind !== "answer") throw new Error("expected the probe");
    const facts = JSON.parse((result.value as { text: string }).text);
    // macOS adds this variable even when spawn receives an empty environment.
    expect(facts.env.filter((name: string) => name !== "__CF_USER_TEXT_ENCODING")).toEqual([]);
    expect(facts).toMatchObject({
      input: input.length,
      argv: [],
      permission: true,
      readEtc: false,
      readCwd: false,
      write: false,
      child: false,
      worker: false,
      addon: false,
      codeGeneration: false,
      ipc: false,
    });
  });
  it.each([
    ["hang", "timeout", { ms: 125 }],
    ["probe", "failed", { answerMaxBytes: 10 }],
    ...(["darwin", "linux"].includes(process.platform)
      ? ([["hang", "too_large", { rssMb: 1 }]] as const)
      : []),
  ] as const)("reaps %s on %s before returning", async (name, kind, overrides) => {
    let pid = 0;
    const result = await runBoundedChild(fixture(name), input, {
      ...options,
      ...overrides,
      onSpawn: (id) => {
        pid = id;
      },
    });
    expect(result).toEqual({ kind });
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
