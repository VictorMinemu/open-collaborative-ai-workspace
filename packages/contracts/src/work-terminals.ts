import { z } from "zod";
import { Id, IsoDateTime } from "./common";

/**
 * Terminals in the Work Zone (ADR-0203): a shell on the person's own computer, opened, seen and typed in by that computer's
 * owner alone. What a terminal shows or is told is in transit only: no schema here has a field for a path, a command, or
 * a title or folder a program announces.
 */

/** `hello.terminals.version` of a daemon that can hold terminals. An older one never receives a `terminal` frame. */
export const DEVICE_TERMINAL_VERSION = 1;

export const WORK_TERMINAL_LIMITS = {
  perDevice: 8,
  perPerson: 16,
  /** Connections to one terminal at once (windows, tabs, the phone). */
  viewers: 4,
  opensPerMinute: 20,
  minCols: 2,
  maxCols: 400,
  minRows: 1,
  maxRows: 200,
  scrollbackLines: 2_000,
  nameMax: 60,
  /** Characters of one input message; a longer paste goes in several. */
  inputMaxChars: 16_384,
  inputBytesPerSecond: 512 * 1024,
  /** Output bytes a connection may leave unacknowledged before the device stops sending to it. */
  windowBytes: 256 * 1024,
  /** Payload of one output frame. */
  outputMaxBytes: 32 * 1024,
  /** Output read from one terminal's programs per second. */
  outputBytesPerSecond: 4 * 1024 * 1024,
  /** A connection is announced to the device again this often, and forgotten there after `attachLapseMs` without it. */
  attachEveryMs: 15_000,
  attachLapseMs: 50_000,
  /** A link that brought no organization rule by then counts as a no. */
  policyGraceMs: 60_000,
  /** Left with nobody looking: at the prompt, and with a program running. */
  idleMs: 12 * 3_600_000,
  idleBusyMs: 72 * 3_600_000,
  /** An opening the computer never answered. */
  startTimeoutMs: 20_000,
} as const;

const Cols = z.number().int().min(WORK_TERMINAL_LIMITS.minCols).max(WORK_TERMINAL_LIMITS.maxCols);
const Rows = z.number().int().min(WORK_TERMINAL_LIMITS.minRows).max(WORK_TERMINAL_LIMITS.maxRows);
const size = { cols: Cols, rows: Rows };
const ExitCode = z.number().int().min(-2_147_483_648).max(4_294_967_295).nullable();

/** The name the person gives it. Never one a program announced. */
export const WorkTerminalName = z
  .string()
  .trim()
  .min(1)
  .max(WORK_TERMINAL_LIMITS.nameMax)
  .refine((name) => !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name), { message: "invalid_name" });

export const WorkTerminalState = z.enum(["starting", "running", "exited"]);
export type WorkTerminalState = z.infer<typeof WorkTerminalState>;

/** Why a terminal cannot be opened on one's own computer. Nobody else gets a reason: they get a 404. */
export const WorkTerminalRefusal = z.enum([
  /** The organization has terminals off. */
  "off_policy",
  /** The computer's own switch is off. */
  "off_device",
  /** The runtime on the computer is older than terminals. */
  "unsupported",
  /** The runtime has them, but the terminal component does not load there. */
  "unavailable",
  "offline",
  /** A server other people use too. */
  "shared_server",
  /** A rule or the person's module access takes them away. */
  "denied",
  "limit",
]);
export type WorkTerminalRefusal = z.infer<typeof WorkTerminalRefusal>;

/** The refusal, said to the computer's owner. Shared by the API and the web. */
export const WORK_TERMINAL_REFUSAL_TEXT: Record<WorkTerminalRefusal, string> = {
  off_policy: "Terminals are off for your organization.",
  off_device: "Terminals are off on this computer. Turn them on there first.",
  unsupported: "Update the runtime on this computer to use terminals.",
  unavailable: "This computer can't open terminals: its terminal component didn't load.",
  offline: "This computer is offline.",
  shared_server: "Terminals don't open on a server other people use.",
  denied: "You can't open terminals on this computer.",
  limit: "Too many open terminals. Close one first.",
};

export const WorkTerminalEndReason = z.enum([
  "closed",
  "off_policy",
  "off_device",
  "access_lost",
  "idle",
  "failed",
  "device_restarted",
]);
export type WorkTerminalEndReason = z.infer<typeof WorkTerminalEndReason>;

// ---- HTTP (`/api/v1/work-terminals`) ----

export const WorkTerminal = z.object({
  id: Id,
  deviceId: Id,
  projectId: Id,
  /** The session whose folder it opened in; null = the project's own folder. */
  sessionId: Id.nullable(),
  name: z.string(),
  state: WorkTerminalState,
  exitCode: ExitCode,
  /** A program is running in it (never which one). */
  busy: z.boolean(),
  createdAt: IsoDateTime,
});
export type WorkTerminal = z.infer<typeof WorkTerminal>;

/** One of the viewer's own computers, and whether they can open a terminal there now. */
export const WorkTerminalDevice = z.object({
  deviceId: Id,
  refusal: WorkTerminalRefusal.nullable(),
});
export type WorkTerminalDevice = z.infer<typeof WorkTerminalDevice>;

export const WorkTerminalList = z.object({
  terminals: z.array(WorkTerminal),
  /** Empty while the organization has terminals off, or for a person with no computer of their own. */
  devices: z.array(WorkTerminalDevice),
});
export type WorkTerminalList = z.infer<typeof WorkTerminalList>;

export const OpenWorkTerminalRequest = z.strictObject({
  projectId: Id,
  sessionId: Id.optional(),
  name: WorkTerminalName.optional(),
  ...size,
});
export type OpenWorkTerminalRequest = z.infer<typeof OpenWorkTerminalRequest>;

export const RenameWorkTerminalRequest = z.strictObject({ name: WorkTerminalName });
export const RestartWorkTerminalRequest = z.strictObject(size);

/** On `user:<owner>` only: an id, nothing else. */
export const WorkTerminalChangedEvent = z.strictObject({ terminalId: Id });

export const WORK_TERMINAL_AUDIT = {
  opened: "work_terminal.opened",
  closed: "work_terminal.closed",
  refused: "work_terminal.refused",
} as const;

// ---- the person's socket (`GET /api/v1/live/work-terminal/:id`) ----

export const WorkTerminalClientFrame = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("input"),
    data: z.string().min(1).max(WORK_TERMINAL_LIMITS.inputMaxChars),
  }),
  z.strictObject({ type: z.literal("resize"), ...size }),
  /** Every output byte this window has drawn since its last reset. */
  z.strictObject({ type: z.literal("ack"), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }),
  z.strictObject({ type: z.literal("clear") }),
]);
export type WorkTerminalClientFrame = z.infer<typeof WorkTerminalClientFrame>;

export const WorkTerminalServerFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("state"),
    state: WorkTerminalState,
    exitCode: ExitCode,
    busy: z.boolean(),
    /** The computer is connected to the workspace. */
    online: z.boolean(),
  }),
]);
export type WorkTerminalServerFrame = z.infer<typeof WorkTerminalServerFrame>;

export const WORK_TERMINAL_CLOSE = {
  /** It ended, or a newer window took this one's place: the list says which. */
  done: 1000,
  noPermission: 4403,
  sessionExpired: 4401,
} as const;

// ---- Device Link ----

/** `hello.terminals` and `capabilities.terminals`. The switch is the owner's local one; no server frame sets it. */
export const DeviceTerminalReport = z.object({
  version: z.number().int().min(1),
  optIn: z.boolean(),
  /** The terminal component loads on this computer. */
  available: z.boolean(),
  /** In `hello` only: what it holds now, so the server forgets the rest. */
  open: z
    .array(z.object({ id: Id, state: z.enum(["running", "exited"]), exitCode: ExitCode, busy: z.boolean() }))
    .max(WORK_TERMINAL_LIMITS.perDevice * 2)
    .optional(),
});
export type DeviceTerminalReport = z.infer<typeof DeviceTerminalReport>;

const ref = { terminalId: Id };
const viewer = { terminalId: Id, attachmentId: Id };
export const TerminalOp = z.discriminatedUnion("op", [
  /** The organization's rule, on every link and on every change. The device opens nothing before it. */
  z.strictObject({ op: z.literal("policy"), allowed: z.boolean() }),
  z.strictObject({
    op: z.literal("open"),
    ...ref,
    projectLocalId: z.string().min(1).max(128),
    sessionId: Id.nullable(),
    ...size,
  }),
  /** Again every `attachEveryMs`: the device keeps a connection it knows and sends the screen to one it does not. */
  z.strictObject({ op: z.literal("attach"), ...viewer, ...size }),
  z.strictObject({ op: z.literal("detach"), ...viewer }),
  z.strictObject({
    op: z.literal("input"),
    ...viewer,
    data: z.string().min(1).max(WORK_TERMINAL_LIMITS.inputMaxChars),
  }),
  z.strictObject({ op: z.literal("resize"), ...viewer, ...size }),
  z.strictObject({
    op: z.literal("ack"),
    ...viewer,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({ op: z.literal("clear"), ...ref }),
  z.strictObject({ op: z.literal("restart"), ...ref, ...size }),
  z.strictObject({ op: z.literal("close"), ...ref }),
]);
export type TerminalOp = z.infer<typeof TerminalOp>;

/** API → device, ephemeral like the browser's: never queued, never logged. */
export const TerminalFrame = z.strictObject({ type: z.literal("terminal"), do: TerminalOp });
export type TerminalFrame = z.infer<typeof TerminalFrame>;

/** Device → API: what became of one terminal. Codes only. */
export const TerminalReportFrame = z.strictObject({
  type: z.literal("terminal.report"),
  terminalId: Id,
  report: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("running"), busy: z.boolean() }),
    z.strictObject({ state: z.literal("exited"), exitCode: ExitCode }),
    z.strictObject({ state: z.literal("ended"), reason: WorkTerminalEndReason }),
  ]),
});
export type TerminalReportFrame = z.infer<typeof TerminalReportFrame>;

/** First byte of a terminal's binary frame on the Device Link (a browser frame's is 1). */
export const WORK_TERMINAL_FRAME_KIND = 2;
export const WORK_TERMINAL_FRAME_HEADER_BYTES = 42;
export const WORK_TERMINAL_FRAME_MAX_BYTES =
  WORK_TERMINAL_FRAME_HEADER_BYTES + WORK_TERMINAL_LIMITS.outputMaxBytes;

/** `reset`: forget what is drawn, the screen comes next. `data`: more output. `size`: the screen's size changed. */
const OUTPUT_KINDS = ["reset", "data", "size"] as const;
export type WorkTerminalOutputKind = (typeof OUTPUT_KINDS)[number];
export interface WorkTerminalOutput {
  kind: WorkTerminalOutputKind;
  terminalId: string;
  attachmentId: string;
  /** 0 for a `reset`, then one more per frame: a gap means something was lost and the window must attach again. */
  seq: number;
  cols: number;
  rows: number;
  /** Whole UTF-8 characters. */
  payload: Uint8Array;
}

const UUID_HEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const U32_MAX = 0xffff_ffff;

/** `[kind=2][what][16 terminal][16 connection][u32 seq][u16 cols][u16 rows][payload]`; null when it breaks a bound. */
export function encodeWorkTerminalOutput(frame: WorkTerminalOutput): Uint8Array | null {
  const what = OUTPUT_KINDS.indexOf(frame.kind);
  if (
    what < 0 ||
    !UUID_HEX.test(frame.terminalId) ||
    !UUID_HEX.test(frame.attachmentId) ||
    !Number.isInteger(frame.seq) ||
    frame.seq < 0 ||
    frame.seq > U32_MAX ||
    !Cols.safeParse(frame.cols).success ||
    !Rows.safeParse(frame.rows).success ||
    frame.payload.length > WORK_TERMINAL_LIMITS.outputMaxBytes
  )
    return null;
  const out = new Uint8Array(WORK_TERMINAL_FRAME_HEADER_BYTES + frame.payload.length);
  const view = new DataView(out.buffer);
  out[0] = WORK_TERMINAL_FRAME_KIND;
  out[1] = what;
  for (const [at, id] of [
    [2, frame.terminalId],
    [18, frame.attachmentId],
  ] as const) {
    const hex = id.replaceAll("-", "");
    for (let i = 0; i < 16; i++) out[at + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  view.setUint32(34, frame.seq, false);
  view.setUint16(38, frame.cols, false);
  view.setUint16(40, frame.rows, false);
  out.set(frame.payload, WORK_TERMINAL_FRAME_HEADER_BYTES);
  return out;
}

/** The inverse; null for anything else. */
export function decodeWorkTerminalOutput(bytes: Uint8Array): WorkTerminalOutput | null {
  if (
    bytes.length < WORK_TERMINAL_FRAME_HEADER_BYTES ||
    bytes.length > WORK_TERMINAL_FRAME_MAX_BYTES ||
    bytes[0] !== WORK_TERMINAL_FRAME_KIND
  )
    return null;
  const kind = OUTPUT_KINDS[bytes[1] ?? 255];
  if (!kind) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = (at: number) => {
    let hex = "";
    for (let i = 0; i < 16; i++) hex += (bytes[at + i] ?? 0).toString(16).padStart(2, "0");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const cols = view.getUint16(38, false);
  const rows = view.getUint16(40, false);
  if (!Cols.safeParse(cols).success || !Rows.safeParse(rows).success) return null;
  return {
    kind,
    terminalId: id(2),
    attachmentId: id(18),
    seq: view.getUint32(34, false),
    cols,
    rows,
    payload: bytes.subarray(WORK_TERMINAL_FRAME_HEADER_BYTES),
  };
}

/**
 * Splits text for the wire, never inside a character. Shared by the device (output) and the web (a long paste).
 * `maxUnits` counts UTF-16 units: at most 3 bytes each.
 */
export function chunkTerminalText(text: string, maxUnits: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + maxUnits);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff && end - at > 1) end--;
    out.push(text.slice(at, end));
    at = end;
  }
  return out;
}

/** The live socket of one terminal. */
export function workTerminalPath(terminalId: string): string {
  return `/api/v1/live/work-terminal/${terminalId}`;
}
