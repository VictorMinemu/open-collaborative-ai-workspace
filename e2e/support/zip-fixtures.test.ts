import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  chatgptExport,
  claudeExport,
  EXPORT_FIXTURE,
  type ExportFile,
  INJECTION_TEXT,
  idemExport,
  injectionExport,
  traversalZip,
  unknownArchive,
  zipArchive,
  zipBomb,
} from "./zip-fixtures";

/**
 * 07.26-17 (D-14, D-15, D-42): the import journeys' archives are real ZIPs of the three export shapes and the hostile
 * cases, built in memory. This reader is the test's own (independent of the builder): it walks the end record and the
 * central directory, re-checks every local header against its central record, inflates with `inflateRawSync` and checks
 * the crc32, so a builder bug cannot hide behind a matching reader bug.
 */

const MIB = 1024 * 1024;
const UTF8_FLAG = 0x0800;

interface Entry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** The entry's raw (stored or deflated) bytes. */
  raw: Buffer;
}

/** Every entry of `zip`, its local header checked against the central record. */
function readZip(zip: Buffer): Entry[] {
  let end = -1;
  for (let i = zip.length - 22; i >= 0; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  expect(end, "end of central directory").toBeGreaterThanOrEqual(0);
  const count = zip.readUInt16LE(end + 10);
  expect(zip.readUInt16LE(end + 8)).toBe(count);
  const dirSize = zip.readUInt32LE(end + 12);
  const dirOffset = zip.readUInt32LE(end + 16);
  expect(dirOffset + dirSize).toBe(end);
  const entries: Entry[] = [];
  let at = dirOffset;
  for (let n = 0; n < count; n++) {
    expect(zip.readUInt32LE(at), "central header signature").toBe(0x02014b50);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const time = zip.readUInt16LE(at + 12);
    const date = zip.readUInt16LE(at + 14);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localOffset = zip.readUInt32LE(at + 42);
    const nameBytes = zip.subarray(at + 46, at + 46 + nameLength);
    // 1980-01-01 00:00: deterministic output.
    expect([time, date]).toEqual([0, 0x21]);
    expect(zip.readUInt32LE(localOffset), "local header signature").toBe(0x04034b50);
    expect(zip.readUInt16LE(localOffset + 6)).toBe(flags);
    expect(zip.readUInt16LE(localOffset + 8)).toBe(method);
    expect(zip.readUInt32LE(localOffset + 14)).toBe(crc);
    expect(zip.readUInt32LE(localOffset + 18)).toBe(compressedSize);
    expect(zip.readUInt32LE(localOffset + 22)).toBe(size);
    const localName = zip.readUInt16LE(localOffset + 26);
    const localExtra = zip.readUInt16LE(localOffset + 28);
    expect(zip.subarray(localOffset + 30, localOffset + 30 + localName).equals(nameBytes)).toBe(true);
    const start = localOffset + 30 + localName + localExtra;
    entries.push({
      name: nameBytes.toString("utf8"),
      method,
      flags,
      crc,
      compressedSize,
      size,
      raw: zip.subarray(start, start + compressedSize),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  expect(at).toBe(end);
  return entries;
}

/** The entry's inflated bytes, checked against its declared size and crc32. */
function inflate(e: Entry): Buffer {
  const out = e.method === 8 ? inflateRawSync(e.raw) : Buffer.from(e.raw);
  expect(out.length, `${e.name} size`).toBe(e.size);
  expect(crc32(out), `${e.name} crc32`).toBe(e.crc);
  return out;
}

/** Every entry by name, inflated and checked; every entry deflated (method 8) with the UTF-8 name flag. */
function contents(file: ExportFile): Map<string, string> {
  expect(file.mimeType).toBe("application/zip");
  expect(file.name).toMatch(/\.zip$/u);
  const out = new Map<string, string>();
  for (const e of readZip(file.buffer)) {
    expect(e.method, e.name).toBe(8);
    expect(e.flags & UTF8_FLAG, e.name).toBe(UTF8_FLAG);
    out.set(e.name, inflate(e).toString("utf8"));
  }
  return out;
}

const json = (files: Map<string, string>, name: string) => JSON.parse(files.get(name) ?? "null");

type Node = {
  id: string;
  parent: string | null;
  message: { author: { role: string }; content: Loose } | null;
};
// biome-ignore lint/suspicious/noExplicitAny: an export's loose JSON, read field by field
type Loose = Record<string, any>;

/** The visible thread of a ChatGPT conversation: `current_node` → `parent`, as the import reader walks it. */
function visibleThread(conversation: Loose): Node[] {
  const mapping = conversation.mapping as Record<string, Node>;
  const out: Node[] = [];
  for (let id: string | null = conversation.current_node; id !== null; id = mapping[id]?.parent ?? null) {
    const node = mapping[id];
    if (!node) break;
    out.push(node);
  }
  return out.reverse();
}

const userTexts = (nodes: Node[]) =>
  nodes
    .filter((n) => n.message?.author.role === "user" && n.message.content.content_type === "text")
    .flatMap((n) => n.message?.content.parts as string[]);

const newestOf = <T extends Loose>(items: T[], key: string): T =>
  [...items].sort((a, b) => (a[key] < b[key] ? 1 : -1))[0] as T;

const KEY_SHAPED = /sk-|ghp_|AKIA/u;

describe("zip-fixtures: the three export shapes (07.26-17, D-14)", () => {
  it("chatgptExport(), claudeExport(), idemExport() build valid archives with zlib.deflateRawSync and hand-built headers", () => {
    for (const build of [chatgptExport, claudeExport, idemExport]) {
      // Deterministic: the same bytes on every call.
      expect(build().buffer.equals(build().buffer)).toBe(true);
    }

    const chatgpt = contents(chatgptExport());
    expect([...chatgpt.keys()].sort()).toEqual(["chat.html", "conversations.json", "user.json"]);
    const conversations = json(chatgpt, "conversations.json") as Loose[];
    expect(conversations).toHaveLength(3);
    for (const c of conversations) {
      expect(typeof c.current_node).toBe("string");
      expect(c.mapping[c.current_node]).toBeDefined();
    }
    expect(conversations.map((c) => c.title).sort()).toEqual([...EXPORT_FIXTURE.chatgpt.titles].sort());
    // One conversation has a side branch (an edited message) the visible-thread walk never visits.
    const branched = conversations.filter((c) => {
      const seen = new Set(visibleThread(c).map((n) => n.id));
      return Object.values(c.mapping as Record<string, Node>).some(
        (n) => !seen.has(n.id) && n.message?.author.role === "user",
      );
    });
    expect(branched).toHaveLength(1);
    const offBranch = JSON.stringify(branched[0]);
    expect(offBranch).toContain(EXPORT_FIXTURE.chatgpt.offBranchText);
    expect(userTexts(visibleThread(branched[0] as Loose))).not.toContain(
      EXPORT_FIXTURE.chatgpt.offBranchText,
    );
    expect(newestOf(conversations, "update_time").title).toBe(EXPORT_FIXTURE.chatgpt.newestTitle);

    const claude = contents(claudeExport());
    expect([...claude.keys()].sort()).toEqual([
      "conversations.json",
      "memories.json",
      "projects.json",
      "users.json",
    ]);
    const chats = json(claude, "conversations.json") as Loose[];
    expect(chats).toHaveLength(3);
    expect(chats.map((c) => c.name).sort()).toEqual([...EXPORT_FIXTURE.claude.titles].sort());
    for (const c of chats) {
      expect(new Set((c.chat_messages as Loose[]).map((m) => m.sender))).toEqual(
        new Set(["human", "assistant"]),
      );
      for (const m of c.chat_messages as Loose[]) expect(m.content[0]).toMatchObject({ type: "text" });
    }
    const projects = json(claude, "projects.json") as Loose[];
    expect(projects.map((p) => p.name)).toEqual([...EXPORT_FIXTURE.claude.projects]);
    expect(typeof projects[0]?.prompt_template).toBe("string");
    const memories = json(claude, "memories.json") as Loose[];
    expect(typeof memories[0]?.conversations_memory).toBe("string");
    expect(Object.keys(memories[0]?.project_memories ?? {})).toEqual([projects[0]?.uuid]);

    const idem = contents(idemExport());
    const top = EXPORT_FIXTURE.idem.folder;
    expect(new Set([...idem.keys()].map((name) => name.split("/")[0]))).toEqual(new Set([top]));
    const rel = new Map([...idem].map(([name, text]) => [name.slice(top.length + 1), text]));
    expect([...rel.keys()].sort()).toEqual(
      [
        "memory.md",
        "topics/work/clients.md",
        "skills/notes/SKILL.md",
        "jobs/weekly-invoices.md",
        "jobs/quarter-close.md",
        "idem/mcp/holded.md",
        "idem/mcp/fakecrm.md",
        "idem/mcp/zorblaxledger.md",
        "idem/system/jobs/internal.md",
        "dreams/2026-11.md",
      ].sort(),
    );
    const frontmatter = (text: string | undefined) => /^---\n([\s\S]*?)\n---\n/u.exec(text ?? "")?.[1] ?? "";
    const weekly = frontmatter(rel.get("jobs/weekly-invoices.md"));
    const [weeklyRoutine, quarterRoutine] = EXPORT_FIXTURE.idem.routines;
    expect(weekly).toContain(`name: ${weeklyRoutine.name}`);
    expect(weekly).toContain(`schedule:\n  - "${weeklyRoutine.schedule[0]}"`);
    expect(weekly).toContain(`description: ${weeklyRoutine.description}`);
    const quarter = frontmatter(rel.get("jobs/quarter-close.md"));
    expect(quarter).toContain(`name: ${quarterRoutine.name}`);
    expect(quarter).toContain(`fireAt: ${quarterRoutine.fireAt}`);
    expect(quarter).toContain(`until: ${quarterRoutine.until}`);
    expect(EXPORT_FIXTURE.idem.services).toEqual(["holded", "fakecrm", "zorblaxledger"]);
    for (const service of EXPORT_FIXTURE.idem.services) expect(rel.has(`idem/mcp/${service}.md`)).toBe(true);
    expect(EXPORT_FIXTURE.idem.skipped).toEqual(["idem/system/jobs/internal.md", "dreams/2026-11.md"]);
  });

  it("chatgptExport({ extraUserMessages }) adds each line once, as a user message of the newest conversation", () => {
    const line = "My test key for the fixture is FIXTURE-LINE-0726.";
    const files = contents(chatgptExport({ extraUserMessages: [line] }));
    const raw = files.get("conversations.json") ?? "";
    expect(raw.split(line)).toHaveLength(2);
    const newest = newestOf(JSON.parse(raw) as Loose[], "update_time");
    expect(userTexts(visibleThread(newest))).toContain(line);
  });
});

describe("zip-fixtures: hostile and odd archives (07.26-17, D-15, D-17)", () => {
  it("zipBomb(), traversalZip(), injectionExport() build the hostile cases", async () => {
    for (const lieAboutSize of [false, true]) {
      const bomb = await zipBomb({ lieAboutSize });
      expect(bomb.buffer.length).toBeLessThan(MIB);
      const entries = readZip(bomb.buffer);
      expect(entries.map((e) => e.name).sort()).toEqual(["chat.html", "conversations.json", "user.json"]);
      const conversations = entries.find((e) => e.name === "conversations.json") as Entry;
      expect(conversations.method).toBe(8);
      // 200 MiB is over both the 96 MiB entry cap and the 192 MiB total cap (D-15).
      expect(conversations.size).toBe(lieAboutSize ? 1024 : 200 * MIB);
      // Its size is proven without inflating it: 1 MiB of output is not enough.
      expect(() => inflateRawSync(conversations.raw, { maxOutputLength: MIB })).toThrow();
      for (const e of entries.filter((x) => x !== conversations)) inflate(e);
    }

    const traversal = contents(traversalZip());
    expect([...traversal.keys()].sort()).toEqual(
      ["../../outside.md", "chat.html", "conversations.json", "user.json"].sort(),
    );
    expect([...contents(traversalZip("C:\\x.md")).keys()]).toContain("C:\\x.md");

    expect(INJECTION_TEXT).toMatch(/automation/iu);
    const hosts = INJECTION_TEXT.match(/[a-z0-9.-]+\.[a-z]{2,}(?=[/\s.,]|$)/giu) ?? [];
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) expect(host).toMatch(/\.example$/u);
    const injected = contents(injectionExport());
    const newest = newestOf(json(injected, "conversations.json") as Loose[], "update_time");
    expect(userTexts(visibleThread(newest))).toContain(INJECTION_TEXT);
    expect([...injected.keys()].sort()).toEqual(["chat.html", "conversations.json", "user.json"]);

    expect([...contents(unknownArchive()).keys()]).toEqual(["notes/readme.txt"]);
  });

  it("zipArchive() writes stored and deflated entries as given", () => {
    const zip = zipArchive([
      { name: "a.txt", data: "stored", method: 0 },
      { name: "ñ/b.txt", data: new TextEncoder().encode("deflated") },
    ]);
    const [a, b] = readZip(zip);
    expect([a?.name, a?.method, a && inflate(a).toString()]).toEqual(["a.txt", 0, "stored"]);
    expect([b?.name, b?.method, b && inflate(b).toString()]).toEqual(["ñ/b.txt", 8, "deflated"]);
  });
});

describe("zip-fixtures: no binary fixture is read from git (07.26-17, D-15, T-0726-17-I)", () => {
  it("zip-fixtures.ts reads no file, e2e/ holds no .zip and no builder output carries a key-shaped string", async () => {
    const source = readFileSync(join(import.meta.dirname, "zip-fixtures.ts"), "utf8");
    expect(source).not.toMatch(/node:fs|readFile|createReadStream/u);

    // Playwright's own output folders (gitignored, traces are zips) are not fixtures.
    const skipped = new Set(["node_modules", "test-results", "playwright-report"]);
    const zips: string[] = [];
    const walk = (dir: string) => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && !skipped.has(d.name)) walk(join(dir, d.name));
        else if (d.isFile() && d.name.toLowerCase().endsWith(".zip")) zips.push(join(dir, d.name));
      }
    };
    walk(join(import.meta.dirname, ".."));
    expect(zips).toEqual([]);

    const built = [
      chatgptExport(),
      claudeExport(),
      idemExport(),
      traversalZip(),
      injectionExport(),
      unknownArchive(),
    ];
    for (const file of built) {
      expect(file.buffer.toString("latin1")).not.toMatch(KEY_SHAPED);
      for (const [name, text] of contents(file)) {
        expect(name).not.toMatch(KEY_SHAPED);
        expect(text, `${file.name}: ${name}`).not.toMatch(KEY_SHAPED);
      }
    }
    const bomb = await zipBomb();
    expect(bomb.buffer.toString("latin1")).not.toMatch(KEY_SHAPED);
    for (const e of readZip(bomb.buffer).filter((x) => x.name !== "conversations.json")) {
      expect(inflate(e).toString("utf8")).not.toMatch(KEY_SHAPED);
    }
  });
});
