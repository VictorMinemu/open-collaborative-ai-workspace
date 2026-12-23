import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boundedDependency, createBoundedReader, runBoundedChild } from "./bounded-child";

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

describe("a bounded workbook reader", () => {
  const script = new URL("./bounded-child.fixture.mjs", import.meta.url);
  const caps = {
    concurrency: 1,
    queue: 4,
    ms: 2000,
    heapMb: 64,
    rssMb: 180,
    answerBytes: 512,
    addressSpaceMb: 4096,
  };
  const answer = z.strictObject({ denied: z.literal(true), env: z.array(z.string()).length(0) });
  const input = new Uint8Array(0);

  it("loads YAML in a separate reader without exposing the workbook guard or API dependencies", async () => {
    const dep = boundedDependency("yaml");
    expect(dep.url).toMatch(/\/yaml\//u);
    expect(dep.readable.every((p) => !p.endsWith("apps/api/node_modules"))).toBe(true);
    const read = createBoundedReader({ ...caps, library: "yaml", guard: null });
    expect(
      await read({
        script,
        input,
        args: ["yaml"],
        answer: z.strictObject({ value: z.literal(42), guard: z.literal(false) }),
      }),
    ).toEqual({ ok: true, value: { value: 42, guard: false } });
  });

  it("confines the environment, prevents code generation, rejects unvalidated data and bounds the queue", async () => {
    const read = createBoundedReader(caps);
    const run = (arg: string) => read({ script, args: [arg], answer, input });
    const requests = Array.from({ length: 5 }, () => run("normal"));
    expect(await run("busy")).toEqual({ ok: false, code: "busy" });
    for (const result of await Promise.all(requests))
      expect(result).toEqual({ ok: true, value: { denied: true, env: [] } });
    expect(await run("invalid")).toEqual({ ok: false, code: "failed" });
    expect(await run("over")).toEqual({ ok: false, code: "failed" });
    expect(read.inFlight()).toBe(0);
  });
  it("reports an empty heap abort as too large for workbooks and releases the slot", async () => {
    const read = createBoundedReader(caps);
    const worker = new URL("../modules/artifact/extract/fixtures/oom-worker.mjs", import.meta.url);
    const result = await read({ script: worker, args: [], answer, input, caps: { heapMb: 16 } });
    expect(result).toEqual({ ok: false, code: "too_large" });
    expect(read.inFlight()).toBe(0);
  });
  it("kills unresponsive workers on the deadline and at the RSS limit, and gives slots back", async () => {
    const read = createBoundedReader(caps);
    const run = (overrides: Partial<typeof caps>) =>
      read({ script, args: ["wait"], answer, input, caps: overrides });
    expect(await run({ ms: 75 })).toEqual({ ok: false, code: "timeout" });
    expect(await run({ rssMb: 1 })).toEqual({ ok: false, code: "too_large" });
    expect(read.inFlight()).toBe(0);
  });
});
