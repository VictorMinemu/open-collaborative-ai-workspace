import { describe, expect, it } from "vitest";
import { CapabilitiesFrame, DeviceToServerFrame, HelloFrame, ServerToDeviceFrame } from "./device-link";
import {
  chunkTerminalText,
  decodeWorkTerminalOutput,
  encodeWorkTerminalOutput,
  TerminalFrame,
  WORK_TERMINAL_LIMITS,
  WORK_TERMINAL_REFUSAL_TEXT,
  WorkTerminalName,
  WorkTerminalRefusal,
} from "./work-terminals";

const T = "01a2c882-ec5c-7f75-9cba-b50fc5213419";
const A = "0198c882-0000-7000-8000-000000000001";
const frame = {
  kind: "data" as const,
  terminalId: T,
  attachmentId: A,
  seq: 7,
  cols: 120,
  rows: 40,
  payload: new TextEncoder().encode("héllo \u001b[31m✓"),
};

describe("terminal output frames", () => {
  it("round-trip, whatever the kind", () => {
    for (const kind of ["reset", "data", "size"] as const) {
      const bytes = encodeWorkTerminalOutput({ ...frame, kind });
      expect(bytes?.[0]).toBe(2);
      expect(decodeWorkTerminalOutput(bytes!)).toEqual({ ...frame, kind });
    }
  });

  it("refuse other kinds, short or oversize buffers and sizes out of bounds", () => {
    const bytes = encodeWorkTerminalOutput(frame)!;
    expect(decodeWorkTerminalOutput(bytes.subarray(0, 41))).toBeNull();
    expect(decodeWorkTerminalOutput(Uint8Array.from([1, ...bytes.subarray(1)]))).toBeNull();
    expect(decodeWorkTerminalOutput(Uint8Array.from([2, 9, ...bytes.subarray(2)]))).toBeNull();
    expect(encodeWorkTerminalOutput({ ...frame, cols: 5000 })).toBeNull();
    expect(encodeWorkTerminalOutput({ ...frame, terminalId: "../x" })).toBeNull();
    expect(
      encodeWorkTerminalOutput({
        ...frame,
        payload: new Uint8Array(WORK_TERMINAL_LIMITS.outputMaxBytes + 1),
      }),
    ).toBeNull();
  });
});

describe("terminal frames on the Device Link", () => {
  it("carry ids and sizes, and refuse a path, a command or a title", () => {
    const open = { op: "open", terminalId: T, projectLocalId: "p1", sessionId: null, cols: 80, rows: 24 };
    expect(TerminalFrame.safeParse({ type: "terminal", do: open }).success).toBe(true);
    for (const extra of [{ cwd: "/Users/x" }, { command: "ls" }, { title: "x" }])
      expect(TerminalFrame.safeParse({ type: "terminal", do: { ...open, ...extra } }).success).toBe(false);
    expect(ServerToDeviceFrame.safeParse({ type: "terminal", do: open }).success).toBe(true);
    const report = { type: "terminal.report", terminalId: T, report: { state: "running", busy: true } };
    expect(DeviceToServerFrame.safeParse(report).success).toBe(true);
    expect(DeviceToServerFrame.safeParse({ ...report, title: "vim ~/x" }).success).toBe(false);
  });

  it("an older hello still parses, and a newer report never stops one", () => {
    const hello = {
      type: "hello",
      protocolVersion: 1,
      device: { name: "Mac", platform: "darwin" },
      runtimes: [],
    };
    expect(HelloFrame.parse(hello).terminals).toBeUndefined();
    expect(HelloFrame.parse({ ...hello, terminals: { version: "next" } }).terminals).toBeUndefined();
    expect(
      HelloFrame.parse({ ...hello, terminals: { version: 2, optIn: true, available: true, extra: 1 } })
        .terminals,
    ).toEqual({ version: 2, optIn: true, available: true });
    expect(
      CapabilitiesFrame.parse({
        type: "capabilities",
        catalogs: [],
        fullAccessOptIn: false,
        terminals: { version: 1, optIn: false, available: true },
      }).terminals,
    ).toEqual({ version: 1, optIn: false, available: true });
  });
});

describe("names and texts", () => {
  it("a name is one short visible line", () => {
    expect(WorkTerminalName.parse("  dev server ")).toBe("dev server");
    for (const bad of ["", "a\nb", "\u202egnp", "x".repeat(61)])
      expect(WorkTerminalName.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("every refusal has a sentence", () => {
    expect(Object.keys(WORK_TERMINAL_REFUSAL_TEXT).sort()).toEqual([...WorkTerminalRefusal.options].sort());
  });

  it("text is never cut inside a character", () => {
    const text = `${"a".repeat(3)}😀${"b".repeat(3)}`;
    const parts = chunkTerminalText(text, 4);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(new TextDecoder().decode(new TextEncoder().encode(p))).toBe(p);
    expect(chunkTerminalText("", 4)).toEqual([]);
  });
});
