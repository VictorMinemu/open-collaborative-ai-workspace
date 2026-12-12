import { constants, crc32, deflateRawSync } from "node:zlib";

/**
 * 07.26 (D-14, D-15): synthetic export archives for the assistant import's bounded reader. Test helper only, never
 * imported by production code; every fixture is made-up text, nothing here reads a real export. `zipOf` writes local
 * headers, data, central directory and end record by hand (like `testing-xlsx.ts`), and every field a hostile archive
 * lies about can be overridden per entry or per archive.
 */

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const MIB = 1024 * 1024;
/** General-purpose flag bit 11: the entry name is UTF-8. */
const UTF8_NAMES = 0x800;

export interface FixtureEntry {
  /** The entry name; raw bytes for names a string cannot carry (a NUL byte). */
  name: string | Uint8Array;
  /** The inflated content (stored, or deflated when `deflate` is set). */
  data?: Uint8Array | string;
  deflate?: boolean;
  /** A raw deflate stream made elsewhere (bombs); `crc` and `declaredSize` then describe its inflated content. */
  compressed?: Uint8Array;
  /** Overrides: compression method, general-purpose flags, crc32 and declared sizes (central, local). */
  method?: number;
  flags?: number;
  crc?: number;
  declaredSize?: number;
  localDeclaredSize?: number;
  /**
   * 07.27 (D-52): a Unix mode (type and permission bits, e.g. `0o120777` for a symlink). When set, the central record
   * says "made by Unix" (`0x0314`) and carries the mode in the high half of its external attributes; when unset, the
   * 07.26 bytes (made by 20, attributes 0, or `externalAttributes`) are written unchanged.
   */
  unixMode?: number;
  /** Raw external attributes for an entry made by MS-DOS (made-by 20), e.g. `0x20` (archive bit). */
  externalAttributes?: number;
}

export interface ZipOptions {
  /** The end record's entry counts (0xffff is the zip64 marker). */
  endCount?: number;
  /** A zip64 end-of-central-directory locator just before the end record. */
  zip64Locator?: boolean;
  /** Bytes cut off the end of the archive. */
  truncate?: number;
  /** Central records pointing at another local header offset, by entry index. */
  centralOffsets?: Readonly<Record<number, number>>;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

function bytesOf(data: Uint8Array | string | undefined): Buffer {
  if (data === undefined) return Buffer.alloc(0);
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

/** A ZIP archive of `entries` (stored unless `deflate`; honest sizes and crc32 unless overridden). */
export function zipOf(entries: readonly FixtureEntry[], options: ZipOptions = {}): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  entries.forEach((e, index) => {
    const name = typeof e.name === "string" ? Buffer.from(e.name, "utf8") : Buffer.from(e.name);
    const raw = bytesOf(e.data);
    const body = e.compressed ? Buffer.from(e.compressed) : e.deflate ? deflateRawSync(raw) : raw;
    const method = e.method ?? (e.compressed || e.deflate ? 8 : 0);
    const flags = e.flags ?? UTF8_NAMES;
    const crc = e.crc ?? crc32(raw);
    const size = e.declaredSize ?? raw.length;
    const localSize = e.localDeclaredSize ?? size;
    const madeBy = e.unixMode === undefined ? 20 : 0x0314;
    const attributes = e.unixMode === undefined ? (e.externalAttributes ?? 0) : (e.unixMode << 16) >>> 0;
    const local = Buffer.concat([
      u32(LOCAL),
      u16(20),
      u16(flags),
      u16(method),
      u16(0),
      u16(0x21),
      u32(crc),
      u32(body.length),
      u32(localSize),
      u16(name.length),
      u16(0),
      name,
    ]);
    central.push(
      Buffer.concat([
        u32(CENTRAL),
        u16(madeBy),
        u16(20),
        u16(flags),
        u16(method),
        u16(0),
        u16(0x21),
        u32(crc),
        u32(body.length),
        u32(size),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(attributes),
        u32(options.centralOffsets?.[index] ?? offset),
        name,
      ]),
    );
    parts.push(local, body);
    offset += local.length + body.length;
  });
  const directory = Buffer.concat(central);
  const count = options.endCount ?? entries.length;
  const locator = options.zip64Locator
    ? [Buffer.concat([u32(ZIP64_LOCATOR), u32(0), u32(0), u32(0), u32(1)])]
    : [];
  const end = Buffer.concat([
    u32(END),
    u16(0),
    u16(0),
    u16(count),
    u16(count),
    u32(directory.length),
    u32(offset),
    u16(0),
  ]);
  const all = Buffer.concat([...parts, directory, ...locator, end]);
  return new Uint8Array(all.subarray(0, all.length - (options.truncate ?? 0)));
}

/** Custom instructions as ChatGPT stores them: message metadata, or a `user_editable_context` message. */
export type ChatgptInstructions =
  | { form: "metadata"; aboutUser?: string; aboutModel?: string }
  | { form: "editable"; userProfile?: string; userInstructions?: string };

export interface ChatgptConversationSpec {
  title: string;
  /** Epoch seconds. */
  updateTime: number;
  createTime?: number;
  /** The person's messages on the visible thread, in order. */
  userTexts: readonly string[];
  /** The assistant's replies, one after each user message. */
  assistantTexts?: readonly string[];
  /** A user message edited away: a sibling of the first user message that `current_node` does not reach. */
  offBranchText?: string;
  /** A user message hidden from the conversation (`is_visually_hidden_from_conversation`). */
  hiddenText?: string;
  instructions?: ChatgptInstructions;
}

interface ChatgptNode {
  id: string;
  message: Record<string, unknown> | null;
  parent: string | null;
  children: string[];
}

function chatgptMessage(
  role: "user" | "assistant" | "system",
  text: string,
  metadata: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    author: { role, name: null, metadata: {} },
    content: { content_type: "text", parts: [text] },
    status: "finished_successfully",
    metadata,
  };
}

function instructionsMessage(instructions: ChatgptInstructions): Record<string, unknown> {
  const hidden = { is_visually_hidden_from_conversation: true };
  if (instructions.form === "metadata") {
    return chatgptMessage("user", "", {
      ...hidden,
      user_context_message_data: {
        ...(instructions.aboutUser === undefined ? {} : { about_user_message: instructions.aboutUser }),
        ...(instructions.aboutModel === undefined ? {} : { about_model_message: instructions.aboutModel }),
      },
    });
  }
  return {
    author: { role: "user", name: null, metadata: {} },
    content: {
      content_type: "user_editable_context",
      ...(instructions.userProfile === undefined ? {} : { user_profile: instructions.userProfile }),
      ...(instructions.userInstructions === undefined
        ? {}
        : { user_instructions: instructions.userInstructions }),
    },
    status: "finished_successfully",
    metadata: hidden,
  };
}

/** One element of a ChatGPT `conversations.json`: a `mapping` tree whose `current_node` ends the visible thread. */
export function chatgptConversation(spec: ChatgptConversationSpec): Record<string, unknown> {
  const mapping: Record<string, ChatgptNode> = {};
  let next = 0;
  const add = (message: Record<string, unknown> | null, parent: string | null): string => {
    const id = `node-${next++}`;
    mapping[id] = { id, message, parent, children: [] };
    if (parent !== null) mapping[parent]?.children.push(id);
    return id;
  };
  let last = add(null, null);
  last = add(chatgptMessage("system", "", { is_visually_hidden_from_conversation: true }), last);
  if (spec.instructions) last = add(instructionsMessage(spec.instructions), last);
  if (spec.hiddenText !== undefined) {
    last = add(chatgptMessage("user", spec.hiddenText, { is_visually_hidden_from_conversation: true }), last);
  }
  const replies = spec.assistantTexts ?? [];
  spec.userTexts.forEach((text, i) => {
    const parent = last;
    last = add(chatgptMessage("user", text), parent);
    if (i === 0 && spec.offBranchText !== undefined) add(chatgptMessage("user", spec.offBranchText), parent);
    const reply = replies[i];
    if (reply !== undefined) last = add(chatgptMessage("assistant", reply), last);
  });
  return {
    title: spec.title,
    create_time: spec.createTime ?? spec.updateTime - 60,
    update_time: spec.updateTime,
    mapping,
    moderation_results: [],
    current_node: last,
    conversation_id: `conversation-${spec.updateTime}`,
  };
}

/** A `conversations.json` body. */
export function chatgptConversationsJson(conversations: readonly Record<string, unknown>[]): string {
  return JSON.stringify(conversations);
}

export interface ChatgptExportSpec {
  conversations: readonly Record<string, unknown>[];
  /** Split the conversations over this many `conversations-NNN.json` shards (one `conversations.json` otherwise). */
  shards?: number;
  /** One folder every entry sits in. */
  topFolder?: string;
  /** Deflate the JSON entries (default true). */
  deflate?: boolean;
  extraEntries?: readonly FixtureEntry[];
}

/** The entries of a ChatGPT data export: conversations, `user.json`, `chat.html` and one small image. */
export function chatgptExportEntries(spec: ChatgptExportSpec): FixtureEntry[] {
  const prefix = spec.topFolder ? `${spec.topFolder}/` : "";
  const deflate = spec.deflate ?? true;
  const conversations: FixtureEntry[] = [];
  if (spec.shards && spec.shards > 1) {
    const per = Math.ceil(spec.conversations.length / spec.shards);
    for (let s = 0; s < spec.shards; s++) {
      conversations.push({
        name: `${prefix}conversations-${String(s).padStart(3, "0")}.json`,
        data: chatgptConversationsJson(spec.conversations.slice(s * per, (s + 1) * per)),
        deflate,
      });
    }
  } else {
    conversations.push({
      name: `${prefix}conversations.json`,
      data: chatgptConversationsJson(spec.conversations),
      deflate,
    });
  }
  return [
    ...conversations,
    {
      name: `${prefix}user.json`,
      data: JSON.stringify({ id: "user-fictional", email: "ana@example.test", phone_number: null }),
      deflate,
    },
    { name: `${prefix}chat.html`, data: "<html><body>Fictional chat export</body></html>", deflate },
    { name: `${prefix}file-fictional.png`, data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]) },
    ...(spec.extraEntries ?? []),
  ];
}

/** A ChatGPT data export ZIP. */
export function chatgptExportZip(spec: ChatgptExportSpec): Uint8Array {
  return zipOf(chatgptExportEntries(spec));
}

/**
 * A raw deflate stream of `bytes` copies of `fill`, made in 1 MiB steps so this process never holds the inflated
 * data: every step is the same sync-flushed block run (fresh window, no back-reference across steps), then one empty
 * final block. Returns the stream and the crc32 of the inflated bytes.
 */
function repeatedDeflate(bytes: number, fill: number): { compressed: Buffer; crc: number } {
  const chunk = Buffer.alloc(MIB, fill);
  const step = deflateRawSync(chunk, { level: 9, finishFlush: constants.Z_SYNC_FLUSH });
  const parts: Buffer[] = [];
  let crc = 0;
  for (let left = bytes; left > 0; left -= MIB) {
    if (left >= MIB) {
      parts.push(step);
      crc = crc32(chunk, crc);
    } else {
      const tail = chunk.subarray(0, left);
      parts.push(deflateRawSync(tail, { level: 9, finishFlush: constants.Z_SYNC_FLUSH }));
      crc = crc32(tail, crc);
    }
  }
  parts.push(deflateRawSync(Buffer.alloc(0)));
  return { compressed: Buffer.concat(parts), crc };
}

/** A deflated entry of `bytes` zeros with honest headers (declared size and crc32 tell the truth). */
export function zerosEntry(name: string, bytes: number): FixtureEntry {
  const { compressed, crc } = repeatedDeflate(bytes, 0);
  return { name, compressed, crc, declaredSize: bytes };
}

/**
 * A ChatGPT-shaped ZIP whose `name` entry declares 1 KiB in both headers but inflates to `inflatedBytes` spaces
 * (only inflating shows the truth).
 */
export async function lyingBombZip(name: string, inflatedBytes: number): Promise<Uint8Array> {
  const { compressed } = repeatedDeflate(inflatedBytes, 0x20);
  return zipOf([
    { name, compressed, crc: 0, declaredSize: 1024 },
    { name: "user.json", data: "{}" },
    { name: "chat.html", data: "<html></html>" },
  ]);
}

/** 07.27 (D-52): a symbolic link entry made by Unix whose data is the link's target, as `zip -y` stores one. */
export function symlinkEntry(name: string, target: string): FixtureEntry {
  return { name, data: target, unixMode: 0o120777 };
}

/** 07.27 (D-52): an empty entry made by Unix whose file type is `typeBits` (a FIFO, a device, a socket…). */
export function specialEntry(name: string, typeBits: number): FixtureEntry {
  return { name, unixMode: typeBits | 0o644 };
}

/** A ZIP of `count` entries: the `base` entries, then empty files up to `count`. */
export function manyEntriesZip(count: number, base: readonly FixtureEntry[] = []): Uint8Array {
  const fill = Array.from(
    { length: Math.max(0, count - base.length) },
    (_, i): FixtureEntry => ({ name: `empty-${String(i).padStart(5, "0")}.txt` }),
  );
  return zipOf([...base, ...fill]);
}

/** An OLE/CFB container's first bytes (a legacy Office file or a password-protected one): not a ZIP. */
export const CFB_BYTES: Uint8Array = new Uint8Array([
  0xd0,
  0xcf,
  0x11,
  0xe0,
  0xa1,
  0xb1,
  0x1a,
  0xe1,
  ...new Array<number>(504).fill(0),
]);
