// 07.26 (AGS4-02, D-14, D-15, D-59): the reader of an export from another assistant. It runs as its own Node process,
// never in the API process: `parse.ts` spawns `node` on this file with a bounded heap, the permission model (read
// access to this file only; no child processes, no workers, no addons, no writes), no code generation from strings,
// an empty environment and a fresh temporary working directory, and watches its resident memory and the wall clock.
// Plain JavaScript on purpose: the API's `--import tsx` preload is never inherited. No import but the zlib and buffer
// built-ins, no file or network access, no dynamic code.
//
// argv: <limits JSON: the caps of parse.ts ASSISTANT_IMPORT_CAPS, with inputBytes = this call's byte length>
// stdin: the export bytes (a ZIP, or a bare conversations.json), never written anywhere.
// stdout carries exactly one JSON answer and nothing else (no IPC channel; the parent reads at most answerBytes):
//   { ok: true, source: "chatgpt" | "claude" | "idem", items: [{ kind, title, text, date }], services: [] }
//   { ok: false, error: "unknown_archive" | "zip_bomb" | "encrypted" | "too_many_entries" | "unsafe_archive"
//                       | "nothing_found" | "failed" }
// The ZIP's central directory and every local header are checked by hand before anything is inflated; only the
// entries an extractor needs are inflated, each under its declared size, and checked against its crc32; top-level
// JSON arrays are split element by element under a size and depth cap. Entry names are only compared, never joined
// into a path. The parent enforces heap, memory, time and answer size on its own, so a bug here removes no bound.
// No message, warning or export text ever leaves this process except the answer: the console is silenced and the
// parent drops stderr.
import { Buffer } from "node:buffer";
import { crc32, inflateRawSync } from "node:zlib";

for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;

const limits = JSON.parse(process.argv[2] ?? "{}");

process.stdout.on("error", () => process.exit(0));

function answer(message) {
  let json = JSON.stringify(message);
  if (Buffer.byteLength(json) > limits.answerBytes) json = JSON.stringify({ ok: false, error: "failed" });
  process.stdout.write(json, () => process.exit(0));
}

/** A check failed or a limit was breached: reading stops and the answer is this code. */
class Refused extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** The export from stdin into one buffer allocated once at this call's size; more than announced is `failed`. */
async function input() {
  const data = Buffer.alloc(limits.inputBytes);
  let total = 0;
  for await (const chunk of process.stdin) {
    if (total + chunk.length > data.length) throw new Refused("failed");
    chunk.copy(data, total);
    total += chunk.length;
  }
  return data.subarray(0, total);
}

const CFB = 0xd0cf11e0; // an OLE container: a legacy Office file or a password-protected one
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_COUNT = 0xffff;
const ZIP64_SIZE = 0xffffffff;
const END_SIZE = 22;

// ---------------------------------------------------------------------------------------------------------------
// The ZIP directory (D-15): read and checked before anything is inflated.
// ---------------------------------------------------------------------------------------------------------------

/** The end record: the last signature whose comment length ends the file exactly; none is `unsafe_archive`. */
function endRecord(data) {
  for (let i = data.length - END_SIZE; i >= Math.max(0, data.length - END_SIZE - 0xffff); i--) {
    if (data.readUInt32LE(i) === END && i + END_SIZE + data.readUInt16LE(i + 20) === data.length) return i;
  }
  throw new Refused("unsafe_archive");
}

/** Whether a name is one we can compare safely: relative, `/`-separated, no empty, `.` or `..` segment. */
function safeName(raw, name) {
  if (raw.length === 0) return false;
  for (const byte of raw) if (byte < 0x20 || byte === 0x7f) return false;
  if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/u.test(name)) return false;
  // A directory entry ends with one slash; every segment before it must be a real name.
  const path = name.endsWith("/") ? name.slice(0, -1) : name;
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (Buffer.byteLength(segment) > 255) return false;
  }
  return true;
}

/**
 * Every entry of the archive, checked: no zip64, one disk, the directory right before the end record, at most
 * `limits.entries` entries, no encrypted entry, stored or deflated only, safe and unique names, each local header
 * agreeing with its central record, and data ranges inside the archive that never overlap.
 */
function zipEntries(data) {
  const end = endRecord(data);
  if (end >= 20 && data.readUInt32LE(end - 20) === ZIP64_LOCATOR) throw new Refused("unsafe_archive");
  const disk = data.readUInt16LE(end + 4);
  const directoryDisk = data.readUInt16LE(end + 6);
  const onDisk = data.readUInt16LE(end + 8);
  const count = data.readUInt16LE(end + 10);
  const directorySize = data.readUInt32LE(end + 12);
  const directoryOffset = data.readUInt32LE(end + 16);
  if (count === ZIP64_COUNT || directorySize === ZIP64_SIZE || directoryOffset === ZIP64_SIZE) {
    throw new Refused("unsafe_archive");
  }
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) throw new Refused("unsafe_archive");
  if (directoryOffset + directorySize !== end) throw new Refused("unsafe_archive");
  if (count > limits.entries) throw new Refused("too_many_entries");

  const entries = [];
  const names = new Set();
  let at = directoryOffset;
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || data.readUInt32LE(at) !== CENTRAL) throw new Refused("unsafe_archive");
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    const compressedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    const startDisk = data.readUInt16LE(at + 34);
    const localOffset = data.readUInt32LE(at + 42);
    if (next > end) throw new Refused("unsafe_archive");
    // Bit 0: traditional encryption; bit 6: strong encryption.
    if (flags & 0x41) throw new Refused("encrypted");
    if (method !== 0 && method !== 8) throw new Refused("unsafe_archive");
    if (compressedSize === ZIP64_SIZE || size === ZIP64_SIZE || localOffset === ZIP64_SIZE) {
      throw new Refused("unsafe_archive");
    }
    if (startDisk !== 0 || (method === 0 && compressedSize !== size)) throw new Refused("unsafe_archive");
    const raw = data.subarray(at + 46, at + 46 + nameLength);
    const name = raw.toString("utf8");
    if (!safeName(raw, name) || names.has(name)) throw new Refused("unsafe_archive");
    names.add(name);

    // The local header must say the same thing (with bit 3, its crc and sizes are zero or the same).
    if (localOffset + 30 > directoryOffset || data.readUInt32LE(localOffset) !== LOCAL) {
      throw new Refused("unsafe_archive");
    }
    const localFlags = data.readUInt16LE(localOffset + 6);
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const dataStart = localOffset + 30 + localNameLength + data.readUInt16LE(localOffset + 28);
    const dataEnd = dataStart + compressedSize;
    if (
      (localFlags & 0x49) !== (flags & 0x49) ||
      data.readUInt16LE(localOffset + 8) !== method ||
      localNameLength !== nameLength ||
      dataStart > directoryOffset ||
      !data.subarray(localOffset + 30, localOffset + 30 + nameLength).equals(raw)
    ) {
      throw new Refused("unsafe_archive");
    }
    const described = [crc, compressedSize, size];
    const local = [
      data.readUInt32LE(localOffset + 14),
      data.readUInt32LE(localOffset + 18),
      data.readUInt32LE(localOffset + 22),
    ];
    for (let k = 0; k < 3; k++) {
      const agrees = local[k] === described[k] || (flags & 0x08 && local[k] === 0);
      if (!agrees) throw new Refused("unsafe_archive");
    }
    if (dataEnd > directoryOffset) throw new Refused("unsafe_archive");
    entries.push({ name, method, crc, compressedSize, size, start: localOffset, dataStart, dataEnd });
    at = next;
  }
  if (at !== end) throw new Refused("unsafe_archive");
  const ranges = [...entries].sort((a, b) => a.start - b.start);
  for (let k = 1; k < ranges.length; k++) {
    if (ranges[k].start < ranges[k - 1].dataEnd) throw new Refused("unsafe_archive");
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------
// Detection (D-14): by entry names and content shape, never by the uploaded file's name.
// ---------------------------------------------------------------------------------------------------------------

const CONVERSATION_FILE = /^conversations(-\d{3,})?\.json$/u;

/**
 * The archive's files by path, `__MACOSX/` ignored and one folder shared by every entry stripped (an export zipped
 * again by hand). Directory entries are left out.
 */
function filesOf(entries) {
  const kept = entries.filter((e) => !e.name.startsWith("__MACOSX/"));
  const first = new Set(kept.map((e) => e.name.split("/")[0]));
  const [top] = first;
  const strip = first.size === 1 && kept.every((e) => e.name.includes("/")) ? `${top}/` : "";
  const files = new Map();
  for (const e of kept) {
    const path = e.name.slice(strip.length);
    if (path !== "" && !path.endsWith("/")) files.set(path, e);
  }
  return files;
}

/** Which export this is: `chatgpt`, `claude`, `idem`, `shape` (only conversation files: decided by content) or null. */
function detect(files) {
  const paths = [...files.keys()];
  const conversations = paths.filter((p) => CONVERSATION_FILE.test(p));
  if (
    conversations.length > 0 &&
    (files.has("user.json") || files.has("chat.html") || files.has("index.html"))
  ) {
    return "chatgpt";
  }
  if (files.has("conversations.json") && (files.has("users.json") || files.has("projects.json")))
    return "claude";
  if (files.has("memory.md") && paths.some((p) => /^(topics|jobs|skills)\//u.test(p))) return "idem";
  if (conversations.length > 0 && conversations.length === paths.length) return "shape";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Bounded inflate (D-15): only the needed entries, each under its declared size, checked against its crc32.
// ---------------------------------------------------------------------------------------------------------------

/** Refuses the needed entries as a whole before any is inflated: declared sizes and ratios within the caps. */
function checkNeeded(needed) {
  let total = 0;
  for (const e of needed) {
    if (e.size > limits.entryInflated) throw new Refused("zip_bomb");
    total += e.size;
    if (total > limits.totalInflated) throw new Refused("zip_bomb");
    if (e.method === 8 && e.size >= limits.bombFloorBytes && e.size > limits.bombRatio * e.compressedSize) {
      throw new Refused("zip_bomb");
    }
  }
}

/** One entry's bytes: a stored slice or a raw inflate that may not pass the declared size; crc32 checked. */
function inflate(data, e) {
  const slice = data.subarray(e.dataStart, e.dataEnd);
  let out;
  if (e.method === 0) out = slice;
  else {
    try {
      out = inflateRawSync(slice, { maxOutputLength: Math.max(1, e.size) });
    } catch {
      // A RangeError (more than declared) or any zlib error: the header lied or the stream is broken.
      throw new Refused("unsafe_archive");
    }
  }
  if (out.length !== e.size || crc32(out) >>> 0 !== e.crc) throw new Refused("unsafe_archive");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// JSON (D-15): a top-level array split element by element, each under a size and depth cap.
// ---------------------------------------------------------------------------------------------------------------

function isSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function skipSpace(buf, i) {
  let at = i;
  while (at < buf.length && isSpace(buf[at])) at++;
  return at;
}

/** Past a UTF-8 byte order mark and whitespace. */
function contentStart(buf) {
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  return skipSpace(buf, bom);
}

/** The byte slices of a top-level array's elements; an element over the caps is `failed` as soon as it is seen. */
function* arrayElements(buf) {
  let i = contentStart(buf);
  if (buf[i] !== 0x5b) throw new Refused("failed");
  i = skipSpace(buf, i + 1);
  if (buf[i] === 0x5d) {
    if (skipSpace(buf, i + 1) !== buf.length) throw new Refused("failed");
    return;
  }
  for (;;) {
    const start = i;
    const cap = start + limits.jsonElementBytes;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (; i < buf.length; i++) {
      if (i >= cap) throw new Refused("failed");
      const c = buf[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 0x5c) escaped = true;
        else if (c === 0x22) inString = false;
        continue;
      }
      if (c === 0x22) inString = true;
      else if (c === 0x7b || c === 0x5b) {
        depth++;
        if (depth > limits.jsonDepth) throw new Refused("failed");
      } else if (c === 0x7d || c === 0x5d) {
        if (depth === 0) {
          end = i;
          break;
        }
        depth--;
        if (depth === 0) {
          i++;
          end = i;
          break;
        }
      } else if (c === 0x2c && depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0 || end === start) throw new Refused("failed");
    yield buf.subarray(start, end);
    i = skipSpace(buf, i);
    if (buf[i] === 0x2c) {
      i = skipSpace(buf, i + 1);
      continue;
    }
    if (buf[i] === 0x5d && skipSpace(buf, i + 1) === buf.length) return;
    throw new Refused("failed");
  }
}

/** One element as a value: invalid UTF-8 becomes U+FFFD; a syntax error is `failed`. */
function parseElement(slice) {
  try {
    return JSON.parse(slice.toString("utf8"));
  } catch {
    throw new Refused("failed");
  }
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------------------------
// Plain text (D-15, Pitfall 4): imported text is data.
// ---------------------------------------------------------------------------------------------------------------

/** Control characters other than tab and newline. */
const CONTROL = /[^\P{Cc}\t\n]/gu;

/** Well-formed (lone surrogates replaced), CRLF to LF, no NUL or other control character, trimmed. */
function clean(text) {
  return text.toWellFormed().replace(/\r\n?/gu, "\n").replace(CONTROL, "").trim();
}

/** At most `max` UTF-8 bytes, cut on a character boundary. */
function cutBytes(text, max) {
  if (Buffer.byteLength(text) <= max) return text;
  const buf = Buffer.from(text, "utf8");
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString("utf8", 0, end);
}

/** One line of at most 200 characters (never a broken surrogate pair). */
function cleanTitle(value, fallback) {
  let title = typeof value === "string" ? clean(value).replace(/\s+/gu, " ") : "";
  if (title.length > 200) {
    title = title.slice(0, 200);
    if (/[\uD800-\uDBFF]$/u.test(title)) title = title.slice(0, -1);
  }
  title = title.trim();
  return title === "" ? fallback : title;
}

/** Cleaned and cut text, or null when nothing is left. */
function cleanText(value, maxBytes) {
  if (typeof value !== "string") return null;
  const text = cutBytes(clean(value), maxBytes).trim();
  return text === "" ? null : text;
}

const YEAR_2000 = 946_684_800;
const YEAR_2100 = 4_102_444_800;

function timestamp(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** The UTC `YYYY-MM-DD` of an epoch-seconds timestamp between 2000 and 2100, else null. */
function isoDay(seconds) {
  if (!(seconds >= YEAR_2000 && seconds < YEAR_2100)) return null;
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------
// ChatGPT (D-14, D-59): custom instructions and the most recent conversations, the person's own words only.
// ---------------------------------------------------------------------------------------------------------------

/** Whether `a` is more recent than `b`: update time, then create time, then the earlier in the export. */
function newer(a, b) {
  if (a.updated !== b.updated) return a.updated > b.updated;
  if (a.created !== b.created) return a.created > b.created;
  return a.order < b.order;
}

/** The `size` most recent records seen, kept in a min-heap whose root is the least recent. */
class Recent {
  constructor(size) {
    this.size = size;
    this.heap = [];
  }

  /** Whether a record with this key would be kept. */
  admits(key) {
    return this.size > 0 && (this.heap.length < this.size || newer(key, this.heap[0]));
  }

  add(record) {
    const heap = this.heap;
    if (heap.length < this.size) {
      heap.push(record);
      let i = heap.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (!newer(heap[parent], heap[i])) break;
        [heap[parent], heap[i]] = [heap[i], heap[parent]];
        i = parent;
      }
      return;
    }
    heap[0] = record;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let least = i;
      if (left < heap.length && newer(heap[least], heap[left])) least = left;
      if (right < heap.length && newer(heap[least], heap[right])) least = right;
      if (least === i) break;
      [heap[least], heap[i]] = [heap[i], heap[least]];
      i = least;
    }
  }

  /** Most recent first. */
  sorted() {
    return [...this.heap].sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
  }
}

/** The visible thread: `current_node` → `parent` through `mapping`, bounded and cycle-checked, oldest first. */
function visibleThread(conversation) {
  const mapping = conversation.mapping;
  const thread = [];
  if (!isObject(mapping)) return thread;
  const steps = Object.keys(mapping).length;
  const visited = new Set();
  let id = conversation.current_node;
  while (typeof id === "string" && Object.hasOwn(mapping, id) && !visited.has(id) && visited.size < steps) {
    visited.add(id);
    const node = mapping[id];
    if (!isObject(node)) break;
    if (isObject(node.message)) thread.push(node.message);
    id = node.parent;
  }
  return thread.reverse();
}

/** A visible text message of the person: its string parts joined by a newline, or null. */
function userText(message) {
  if (!isObject(message.author) || message.author.role !== "user") return null;
  if (isObject(message.metadata) && message.metadata.is_visually_hidden_from_conversation === true)
    return null;
  const content = message.content;
  if (!isObject(content) || (content.content_type !== "text" && content.content_type !== "multimodal_text")) {
    return null;
  }
  if (!Array.isArray(content.parts)) return null;
  const text = content.parts
    .filter((part) => typeof part === "string")
    .join("\n")
    .trim();
  return text === "" ? null : text;
}

/** The person's words inside OpenAI's preamble and a triple-backtick fence; the value itself otherwise. */
function unfence(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  const open = trimmed.indexOf("```");
  if (open <= 0 || !trimmed.endsWith("```")) return value;
  const close = trimmed.length - 3;
  return close > open + 3 ? trimmed.slice(open + 3, close) : value;
}

/** Custom instructions carried by a message, in either form ChatGPT stores them (absent keys are normal, D-59). */
function instructionsOf(message) {
  const found = {};
  const data = isObject(message.metadata) ? message.metadata.user_context_message_data : undefined;
  if (isObject(data)) {
    found.about = data.about_user_message;
    found.model = data.about_model_message;
  }
  const content = message.content;
  if (isObject(content) && content.content_type === "user_editable_context") {
    found.about ??= unfence(content.user_profile);
    found.model ??= unfence(content.user_instructions);
  }
  const about = cleanText(found.about, limits.itemTextBytes);
  const model = cleanText(found.model, limits.itemTextBytes);
  return about === null && model === null ? null : { about, model };
}

/** Reads ChatGPT conversations one element at a time, keeping only compact results (never the parsed object). */
class ChatgptReader {
  constructor() {
    this.order = 0;
    this.recent = new Recent(limits.conversations);
    this.instructions = null;
  }

  add(conversation) {
    if (!isObject(conversation) || !isObject(conversation.mapping)) return;
    const key = {
      updated: timestamp(conversation.update_time),
      created: timestamp(conversation.create_time),
      order: this.order++,
    };
    const thread = visibleThread(conversation);
    if (this.instructions === null || newer(key, this.instructions.key)) {
      for (const message of thread) {
        const found = instructionsOf(message);
        if (found) {
          this.instructions = { ...found, key };
          break;
        }
      }
    }
    if (!this.recent.admits(key)) return;
    const texts = [];
    for (const message of thread) {
      const text = userText(message);
      if (text !== null) texts.push(text);
    }
    const text = cleanText(texts.join("\n\n"), limits.conversationTextBytes);
    if (text === null) return;
    const day = isoDay(key.updated) ?? isoDay(key.created);
    const title = cleanTitle(conversation.title, "Untitled conversation");
    this.recent.add({ ...key, item: { kind: "conversation", title, text, date: day } });
  }

  items() {
    const items = [];
    if (this.instructions?.model) {
      items.push({
        kind: "instructions",
        title: "How I want you to answer",
        text: this.instructions.model,
        date: null,
      });
    }
    if (this.instructions?.about) {
      items.push({ kind: "about", title: "About me", text: this.instructions.about, date: null });
    }
    for (const record of this.recent.sorted()) items.push(record.item);
    return items;
  }
}

/**
 * Reads conversation files with the ChatGPT reader. `source` null decides by the first object element's shape
 * (`mapping` → ChatGPT, `chat_messages` → Claude); a Claude export has nothing to give yet (plan 25).
 */
function readConversations(loaders, source) {
  const reader = new ChatgptReader();
  let decided = source;
  for (const load of loaders) {
    for (const slice of arrayElements(load())) {
      const value = parseElement(slice);
      if (!isObject(value)) continue;
      if (decided === null) {
        if (isObject(value.mapping)) decided = "chatgpt";
        else if (Array.isArray(value.chat_messages)) throw new Refused("nothing_found");
        else throw new Refused("unknown_archive");
      }
      reader.add(value);
    }
  }
  return { source: "chatgpt", items: reader.items() };
}

// ---------------------------------------------------------------------------------------------------------------
// The answer.
// ---------------------------------------------------------------------------------------------------------------

/** The items that fit: at most `limits.items`, and their encoded size within `limits.answerBudgetBytes`. */
function bounded(items) {
  const kept = [];
  let bytes = 0;
  for (const item of items) {
    if (kept.length >= limits.items) break;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > limits.answerBudgetBytes) break;
    kept.push(item);
  }
  return kept;
}

function fromZip(data) {
  const files = filesOf(zipEntries(data));
  const kind = detect(files);
  if (kind === null) throw new Refused("unknown_archive");
  // Claude and IDEM are recognized; plan 25 adds their extraction.
  if (kind === "claude" || kind === "idem") throw new Refused("nothing_found");
  const needed = [...files.entries()]
    .filter(([path]) => CONVERSATION_FILE.test(path))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry);
  checkNeeded(needed);
  return readConversations(
    needed.map((entry) => () => inflate(data, entry)),
    kind === "chatgpt" ? "chatgpt" : null,
  );
}

function read(data) {
  if (data.length >= 4 && data.readUInt32BE(0) === CFB) throw new Refused("unknown_archive");
  if (data.length >= 4 && data.readUInt32LE(0) === LOCAL) return fromZip(data);
  // A bare `[`: one conversations.json, decided by its content.
  if (data[contentStart(data)] === 0x5b) return readConversations([() => data], null);
  throw new Refused("unknown_archive");
}

try {
  const { source, items } = read(await input());
  const kept = bounded(items);
  if (kept.length === 0) throw new Refused("nothing_found");
  answer({ ok: true, source, items: kept, services: [] });
} catch (err) {
  answer({ ok: false, error: err instanceof Refused ? err.code : "failed" });
}
