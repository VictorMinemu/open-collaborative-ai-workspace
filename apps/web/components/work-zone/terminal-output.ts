import { type SessionEvent, TERMINAL_COMMAND_BYTES, WorkSessionTerminal } from "@ocw/contracts";

type Stream = WorkSessionTerminal["stream"];
type Escape = "text" | "escape" | "intermediate" | "csi" | "string" | "terminator";
type Cursor = { offset: number; mode: Escape; omitted?: true };

export type LiveTerminal = Pick<WorkSessionTerminal, "sessionId" | "commandId" | "attemptId" | "origin"> & {
  bytes: number;
  rows: number;
  cursors: Partial<Record<Stream, Cursor>>;
  stdout?: string;
  stderr?: string;
  combined?: string;
  gap: boolean;
  truncated: boolean;
  complete: boolean;
};

export function sameCommand(
  current: LiveTerminal | WorkSessionTerminal,
  event: Extract<SessionEvent, { type: "command.started" | "command.completed" }> | WorkSessionTerminal,
) {
  return (
    current.commandId === event.commandId &&
    current.attemptId === event.attemptId &&
    current.origin === event.origin
  );
}

// Control strings (including OSC hyperlinks) can span arbitrarily many frames.
// Carry only a parser state per stream. Never keep their payload or interpret it.
function plainText(input: string, mode: Escape) {
  let text = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (mode === "string" || mode === "terminator") {
      if (code === 7 || code === 0x9c || (mode === "terminator" && ch === "\\")) mode = "text";
      else mode = code === 27 ? "terminator" : "string";
      continue;
    }
    if (code === 27) mode = "escape";
    else if (code === 0x9b || (mode === "escape" && ch === "[")) mode = "csi";
    else if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(code) || (mode === "escape" && "]PX^_".includes(ch)))
      mode = "string";
    else if (mode === "csi") {
      if (code >= 0x40 && code <= 0x7e) mode = "text";
    } else if (mode !== "text") mode = code >= 0x20 && code <= 0x2f ? "intermediate" : "text";
    else if (ch === "\n" || ch === "\t" || !/[\p{Cc}\p{Bidi_Control}]/u.test(ch)) text += ch;
  }
  return { text, mode };
}

// One command per session, one scheduled batch at most. Both stages use the
// same wire byte and row ceiling, across streams. Bound tiny fragments too.
const MAX_ROWS = 512;
const MAX_CHUNKS = 256;

function fit(input: string, current: { bytes: number; rows: number }, newStream: boolean) {
  let bytes = current.bytes;
  let rows = current.rows + Number(newStream);
  let end = 0;
  for (const ch of input) {
    const code = ch.codePointAt(0)!;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    const nextRows = rows + Number(ch === "\n");
    if (bytes + size > TERMINAL_COMMAND_BYTES || nextRows > MAX_ROWS) break;
    bytes += size;
    rows = nextRows;
    end += ch.length;
  }
  return { bytes, rows: end ? rows : current.rows, text: input.slice(0, end), truncated: end < input.length };
}

/** A byte offset refers to the validated wire text, before control stripping.
 * A missing prefix can hide an escape introducer. Stop only that stream. */
export function appendTerminal(previous: LiveTerminal | undefined, frame: WorkSessionTerminal): LiveTerminal {
  const { sessionId, commandId, attemptId, origin, stream } = frame;
  const current: LiveTerminal =
    previous && previous.sessionId === sessionId && sameCommand(previous, frame)
      ? previous
      : {
          sessionId,
          commandId,
          attemptId,
          origin,
          cursors: {},
          bytes: 0,
          rows: 0,
          gap: false,
          truncated: false,
          complete: false,
        };
  const cursor = current.cursors[stream] ?? { offset: 0, mode: "text" };
  if (current.complete || current.truncated || cursor.omitted || frame.offset < cursor.offset) return current;
  if (frame.offset !== cursor.offset)
    return { ...current, gap: true, cursors: { ...current.cursors, [stream]: { ...cursor, omitted: true } } };
  const { bytes, rows, text, truncated } = fit(frame.text, current, !current.cursors[stream]);
  const clean = plainText(text, cursor.mode);
  return {
    ...current,
    bytes,
    rows,
    cursors: {
      ...current.cursors,
      [stream]: { offset: cursor.offset + (bytes - current.bytes), mode: clean.mode },
    },
    [stream]: (current[stream] ?? "") + clean.text,
    truncated: truncated || frame.truncated,
  };
}

interface BatchOptions {
  id: string;
  signal: AbortSignal;
  terminalAccessCurrent: () => boolean;
  watch: (check: () => void) => () => void;
  schedule: (paint: () => void) => number;
  cancel: (id: number) => void;
  publish: (frames: readonly WorkSessionTerminal[]) => void;
  clear: () => void;
}

/** The existing session subscription feeds an open tab only. A durable event
 * drains pending bytes first, so completion cannot overtake the last update. */
export function createTerminalBatch(options: BatchOptions) {
  let close: (() => void) | undefined;
  let paint: number | undefined;
  let revision = 0;
  let queue: WorkSessionTerminal[] = [];
  let pending = { bytes: 0, rows: 0 };
  let offsets: Partial<Record<Stream, number>> = {};

  function take() {
    if (paint !== undefined) options.cancel(paint);
    paint = undefined;
    revision++;
    const frames = queue;
    queue = [];
    pending = { bytes: 0, rows: 0 };
    offsets = {};
    return frames;
  }
  function current() {
    if (!close) return false;
    if (!options.signal.aborted && options.terminalAccessCurrent()) return true;
    close();
    return false;
  }
  function open() {
    close?.();
    const stop = () => {
      if (close !== stop) return;
      close = undefined;
      take();
      unsubscribe();
      options.signal.removeEventListener("abort", stop);
      options.clear();
    };
    const unsubscribe = options.watch(current);
    close = stop;
    options.signal.addEventListener("abort", stop, { once: true });
    current();
    return stop;
  }
  function flush() {
    if (queue.length && current()) options.publish(take());
  }
  function push(data: unknown) {
    if (!current()) return;
    const frame = WorkSessionTerminal.safeParse(data).data;
    if (!frame || frame.sessionId !== options.id) return;
    const last = queue.at(-1);
    if (last && (!sameCommand(frame, last) || last.truncated)) return;
    const { stream, offset } = frame;
    const next = offsets[stream];
    if (next !== undefined && offset < next) return;
    const { bytes, rows, text, truncated } = fit(frame.text, pending, next === undefined);
    if (!text || queue.length >= MAX_CHUNKS) {
      if (last) queue[queue.length - 1] = { ...last, truncated: true };
      return;
    }
    offsets[stream] = offset + (bytes - pending.bytes);
    pending = { bytes, rows };
    queue.push(truncated ? { ...frame, text, truncated: true } : frame);
    if (paint === undefined) {
      const batch = revision;
      paint = options.schedule(() => {
        if (revision === batch) flush();
      });
    }
  }
  return {
    open,
    push,
    flush,
    retire: () => close?.(),
    pending: () => ({ ...pending, chunks: queue.length }),
  };
}
