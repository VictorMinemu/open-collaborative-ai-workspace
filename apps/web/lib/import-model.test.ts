import {
  IMPORT_ITEM_GROUPS,
  IMPORT_REFUSAL_CODES,
  IMPORT_STATUSES,
  type ImportItem,
  type ImportPreview,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  checkImportFile,
  countsLines,
  cutOf,
  groupState,
  IMPORT_GROUP_META,
  IMPORT_SENTENCES,
  importFolder,
  importStepOf,
  initialSelection,
  PROMPT_LANGUAGE_KEY,
  pasteMeter,
  promptLanguageOf,
  refusalSentence,
  routinePrefill,
  SOURCE_LABEL,
  selectionSummary,
} from "./import-model";

/**
 * The Import page's pure model (07.26 D-15, D-16, D-17, D-61; UI-SPEC § 4.4–4.13): every status, refusal, selection
 * state, language choice, size rule and count line, in the UI-SPEC's words.
 */

const MiB = 1024 * 1024;
const HASH = "a".repeat(64);

function item(
  id: string,
  group: ImportItem["group"],
  bytes = 1024,
  over: Partial<ImportItem> = {},
): ImportItem {
  return { id, group, title: `Item ${id}`, bytes, flag: null, text: `text ${id}`, ...over };
}

function preview(items: ImportItem[]): ImportPreview {
  return { source: "chatgpt", items, hash: HASH, bytes: items.reduce((n, i) => n + i.bytes, 0) };
}

describe("importStepOf maps every status to its step", () => {
  it("covers the contract's statuses", () => {
    const expected = {
      uploading: "uploading",
      parsing: "reading",
      ready: "preview",
      applied: "result",
      undone: "undone",
      failed: "refused",
      expired: "expired",
    } as const;
    for (const status of IMPORT_STATUSES) expect(importStepOf(status)).toBe(expected[status]);
    expect(Object.keys(expected).sort()).toEqual([...IMPORT_STATUSES].sort());
  });
});

describe("refusalSentence covers every IMPORT_REFUSAL_CODES value", () => {
  it("has a non-empty sentence for each code", () => {
    for (const code of IMPORT_REFUSAL_CODES) {
      const s = refusalSentence(code, { source: "chatgpt", size: 80 * MiB, limit: 64 * MiB });
      expect(s.length, code).toBeGreaterThan(0);
    }
  });

  it("says § 4.7's words", () => {
    const ctx = { source: "chatgpt" } as const;
    expect(refusalSentence("unknown_archive", ctx)).toBe(
      "This isn't an export we can read. Upload a ZIP from IDEM, ChatGPT or Claude, or paste the answer to the prompt.",
    );
    expect(refusalSentence("too_large", { ...ctx, size: 80 * MiB, limit: 64 * MiB })).toBe(
      "This file is 80 MB. Exports can be up to 64 MB.",
    );
    expect(refusalSentence("zip_bomb", ctx)).toBe(
      "This ZIP unpacks to more data than we can read safely. Upload the export just as you downloaded it.",
    );
    expect(refusalSentence("encrypted", ctx)).toBe(
      "This ZIP is protected with a password. Download the export again and upload it without a password.",
    );
    expect(refusalSentence("too_many_entries", ctx)).toBe(
      "This ZIP has more than 5,000 files. Upload the export just as you downloaded it.",
    );
    expect(refusalSentence("unsafe_archive", ctx)).toBe(
      "This ZIP has files we can't read safely. Upload the export just as you downloaded it.",
    );
    expect(refusalSentence("daily_limit", ctx)).toBe("You've imported 5 times today. Try again tomorrow.");
    expect(refusalSentence("one_at_a_time", ctx)).toBe(
      "Another import is still being read. Wait for it to finish, then try again.",
    );
    expect(refusalSentence("paste_too_long", ctx)).toBe(
      "Pasted text can be up to 256 KB. Paste a shorter answer.",
    );
    expect(refusalSentence("nothing_found", { source: "paste", paste: true })).toBe(
      "We couldn't find anything to import. Paste the whole answer, including the END line.",
    );
    expect(refusalSentence("nothing_found", ctx)).toBe("We couldn't find anything to import in this export.");
    expect(refusalSentence("timeout", ctx)).toBe(
      "Reading this export took too long. Try again with a smaller export.",
    );
    expect(refusalSentence("failed", ctx)).toBe("Couldn't read this export. Try again.");
    expect(refusalSentence("preview_stale", ctx)).toBe("This preview changed. Review it again.");
    expect(refusalSentence("import_expired", ctx)).toBe("This import can't be undone anymore.");
    expect(refusalSentence("offline", ctx)).toBe("You're offline. Try again when you're back online.");
  });

  it("a paste source reads the paste variant of nothing_found by itself", () => {
    expect(refusalSentence("nothing_found", { source: "paste" })).toBe(IMPORT_SENTENCES.nothingFoundPaste);
  });
});

describe("selection counts and the mixed state per group", () => {
  const p = preview([
    item("m1", "memory"),
    item("m2", "memory", 2048),
    item("m3", "memory"),
    item("c1", "conversations", 4096),
    item("s1", "services", 0),
  ]);

  it("checks every item but services", () => {
    const sel = initialSelection(p);
    expect([...sel].sort()).toEqual(["c1", "m1", "m2", "m3"]);
  });

  it("all, mixed and none", () => {
    const ids = ["m1", "m2", "m3"];
    const all = initialSelection(p);
    expect(groupState(all, ids)).toBe("all");
    const one = new Set(all);
    one.delete("m2");
    expect(groupState(one, ids)).toBe("mixed");
    const none = new Set(["c1"]);
    expect(groupState(none, ids)).toBe("none");
    expect(groupState(all, [])).toBe("none");
  });

  it("selected of total and the selected bytes", () => {
    const sel = initialSelection(p);
    sel.delete("m2");
    expect(selectionSummary(p, sel)).toEqual({ selected: 3, total: 4, bytes: 1024 + 1024 + 4096 });
    expect(selectionSummary(p, new Set())).toEqual({ selected: 0, total: 4, bytes: 0 });
  });
});

describe("the prompt language follows the browser and can be switched", () => {
  it("es for Spanish browsers, en otherwise", () => {
    expect(promptLanguageOf("es-ES")).toBe("es");
    expect(promptLanguageOf("es")).toBe("es");
    expect(promptLanguageOf("ES-mx")).toBe("es");
    expect(promptLanguageOf("en-GB")).toBe("en");
    expect(promptLanguageOf("fr")).toBe("en");
    expect(promptLanguageOf("estonian")).toBe("en");
    expect(promptLanguageOf(undefined)).toBe("en");
  });

  it("a stored session choice wins over the browser", () => {
    expect(promptLanguageOf("en-US", "es")).toBe("es");
    expect(promptLanguageOf("es-ES", "en")).toBe("en");
    expect(promptLanguageOf("es-ES", "de")).toBe("es");
    expect(promptLanguageOf("es-ES", null)).toBe("es");
    expect(PROMPT_LANGUAGE_KEY).toBe("ocw:import-prompt-language");
  });
});

describe("checkImportFile and pasteMeter", () => {
  it("refuses an archive over the server's limit before any upload", () => {
    expect(checkImportFile({ name: "export.zip", size: 80 * MiB }, 64 * MiB)).toEqual({
      ok: false,
      code: "too_large",
    });
    expect(checkImportFile({ name: "export.zip", size: 64 * MiB }, 64 * MiB)).toEqual({
      ok: true,
      kind: "archive",
    });
  });

  it("accepts ZIP, JSON, Markdown and text, case-insensitive; refuses the rest", () => {
    expect(checkImportFile({ name: "Export.ZIP", size: 10 }, 64 * MiB)).toEqual({
      ok: true,
      kind: "archive",
    });
    expect(checkImportFile({ name: "conversations.json", size: 10 }, 64 * MiB)).toEqual({
      ok: true,
      kind: "archive",
    });
    expect(checkImportFile({ name: "answer.md", size: 10 }, 64 * MiB)).toEqual({ ok: true, kind: "text" });
    expect(checkImportFile({ name: "answer.TXT", size: 10 }, 64 * MiB)).toEqual({ ok: true, kind: "text" });
    expect(checkImportFile({ name: "setup.exe", size: 10 }, 64 * MiB)).toEqual({
      ok: false,
      code: "unknown_archive",
    });
    expect(checkImportFile({ name: "zip", size: 10 }, 64 * MiB)).toEqual({
      ok: false,
      code: "unknown_archive",
    });
  });

  it("text files are pastes: 256 KB at most, and they work without storage", () => {
    expect(checkImportFile({ name: "a.md", size: 262_145 }, 64 * MiB)).toEqual({
      ok: false,
      code: "paste_too_long",
    });
    expect(checkImportFile({ name: "a.md", size: 262_144 }, null)).toEqual({ ok: true, kind: "text" });
    expect(checkImportFile({ name: "a.zip", size: 10 }, null)).toEqual({ ok: false, code: "no_storage" });
  });

  it("the paste meter shows from 200 KB, warns from 240 KB, is over above 256 KB", () => {
    expect(pasteMeter("")).toEqual({ kb: 0, show: false, warn: false, over: false });
    expect(pasteMeter("x".repeat(200 * 1024 - 1)).show).toBe(false);
    expect(pasteMeter("x".repeat(200 * 1024))).toEqual({ kb: 200, show: true, warn: false, over: false });
    expect(pasteMeter("x".repeat(240 * 1024))).toEqual({ kb: 240, show: true, warn: true, over: false });
    expect(pasteMeter("x".repeat(262_144))).toEqual({ kb: 256, show: true, warn: true, over: false });
    expect(pasteMeter("x".repeat(262_145))).toEqual({ kb: 257, show: true, warn: true, over: true });
    // UTF-8 bytes, not characters.
    expect(pasteMeter("é".repeat(131_073)).over).toBe(true);
  });
});

describe("cut lines, counts, the folder and the routine prefill", () => {
  it("cutOf recognises the fixed lines at the end and nothing else", () => {
    expect(cutOf("hello\n[cut: longer than 16 KB]")).toBe("16 KB");
    expect(cutOf("hello\n[cut: longer than 64 KB]\n")).toBe("64 KB");
    expect(cutOf("hello\n[cut: longer than 1 MB]")).toBe("1 MB");
    expect(cutOf("[cut: longer than 16 KB]\nmore after")).toBeNull();
    expect(cutOf("hello [cut: longer than 16 KB]")).toBeNull();
    expect(cutOf("hello")).toBeNull();
  });

  it("countsLines in group order with singulars, zero groups absent", () => {
    expect(countsLines({ memory: 1, conversations: 22 })).toEqual(["1 memory note", "22 conversations"]);
    expect(
      countsLines({
        conversations: 1,
        routines: 2,
        skills: 1,
        projects: 3,
        about: 1,
        instructions: 2,
        memory: 12,
        services: 4,
      }),
    ).toEqual([
      "12 memory notes",
      "2 instructions files",
      "1 about-you file",
      "3 projects",
      "1 skill (kept as notes)",
      "2 routines",
      "1 conversation",
    ]);
    expect(countsLines({ memory: 0, instructions: 1, skills: 2 })).toEqual([
      "1 instructions file",
      "2 skills (kept as notes)",
    ]);
  });

  it("importFolder uses the UTC date of the parse", () => {
    expect(importFolder("chatgpt", "2026-12-11T10:42:00Z")).toBe("imported/chatgpt/2026-12-11");
    expect(importFolder("idem", "2026-12-11T23:59:59.000Z")).toBe("imported/idem/2026-12-11");
  });

  it("routinePrefill cuts the name to 80 and keeps the cron only when given", () => {
    const long = "n".repeat(120);
    expect(routinePrefill({ name: long, cron: "0 8 * * 1-5", instructions: "Summarise" })).toEqual({
      name: "n".repeat(80),
      cron: "0 8 * * 1-5",
      instructions: "Summarise",
    });
    expect(
      routinePrefill({ name: "Morning", cron: "0 8 * * *", scheduleText: "every day", instructions: "x" }),
    ).toEqual({ name: "Morning", cron: "0 8 * * *", instructions: "x" });
    expect(
      routinePrefill({ name: "Morning", scheduleText: "every weekday at 8:00", instructions: "x" }),
    ).toEqual({
      name: "Morning",
      scheduleText: "every weekday at 8:00",
      instructions: "x",
    });
    expect(routinePrefill({ name: "Morning", instructions: "x" })).toEqual({
      name: "Morning",
      instructions: "x",
    });
  });

  it("labels: sources and groups", () => {
    expect(SOURCE_LABEL).toEqual({
      idem: "IDEM",
      chatgpt: "ChatGPT",
      claude: "Claude",
      paste: "another assistant",
    });
    expect(Object.keys(IMPORT_GROUP_META)).toEqual([...IMPORT_ITEM_GROUPS]);
    expect(IMPORT_ITEM_GROUPS.map((g) => IMPORT_GROUP_META[g].label)).toEqual([
      "Memory",
      "Instructions",
      "About you",
      "Projects",
      "Skills",
      "Routines",
      "Recent conversations",
      "Services",
    ]);
  });
});
