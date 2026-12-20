import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENTS_PER_MESSAGE, sanitizeFilename } from "./attachments";
import {
  AgentChannelFileSend,
  AgentChannelFileSendResponse,
  CARD_ROOTS,
  CODE_EXTENSIONS,
  CreateSavedFileRequest,
  extensionOf,
  FILE_LIMITS,
  FILE_ROOTS,
  FILE_SEND_EXTENSIONS,
  FILE_SEND_LIMITS,
  FILE_SEND_SENTENCES,
  FILE_SENTENCES,
  FileRef,
  FileSendRefusal,
  HTML_EXTENSIONS,
  IMAGE_EXTENSIONS,
  isTextFile,
  MARKDOWN_EXTENSIONS,
  MessageFileRefView,
  nextFreeName,
  PDF_EXTENSIONS,
  PLAIN_TEXT_EXTENSIONS,
  PreviewTokenRequest,
  parseSavedPath,
  SAVED_FILES_MAX_BYTES,
  SAVED_FILES_MAX_COUNT,
  SavedFile,
  SavedFileEvent,
  SavedFileName,
  SavedFolder,
  SavedPathError,
  SecretWarning,
  SendToChatRequest,
  TEXT_FILE_EXTENSIONS,
  UpdateSavedFileRequest,
  UploadsQuery,
  VersionConflict,
  viewerKindOf,
} from "./files";

const ID = "0190f1a2-3b4c-7d5e-8f60-718293a4b5c6";
const ID2 = "0190f1a2-3b4c-7d5e-8f60-718293a4b5c7";

describe("viewerKindOf picks by extension, case-insensitive, never by content type (D-14, UI-SPEC § 3.2)", () => {
  it.each([
    ["report.MD", "markdown"],
    ["notes.markdown", "markdown"],
    ["page.htm", "html"],
    ["index.HTML", "html"],
    ["data.json", "json"],
    ["clip.M4A", "audio"],
    ["movie.webm", "video"],
    ["workbook.xlsx", "table"],
    ["file.xlsm", "table"],
    ["old.xls", "table"],
    ["report.ods", "table"],
    ["rows.tsv", "table"],
    ["docs.RTF", "document"],
    ["doc.docx", "document"],
    ["map.geojson", "json"],
    ["events.jsonl", "json"],
    ["test.card", "other"],
    ["logo.svg", "code"],
    ["main.tsx", "code"],
    ["notes.csv", "table"],
    ["server.LOG", "text"],
    ["scan.pdf", "pdf"],
    ["photo.avif", "image"],
    ["shot.JPEG", "image"],
    ["archive.zip", "other"],
    ["Makefile", "other"],
    [".bashrc", "other"],
    ["trailing.", "other"],
    ["dir/sub/readme.md", "markdown"],
  ] as const)("%s → %s", (name, kind) => {
    expect(viewerKindOf(name)).toBe(kind);
  });

  it("an svg is code and never an image (F3)", () => {
    expect(viewerKindOf("logo.svg")).toBe("code");
    expect(IMAGE_EXTENSIONS).not.toContain("svg");
  });

  it("extensionOf is the lowercase text after the last dot of the last segment", () => {
    expect(extensionOf("a.b.TXT")).toBe("txt");
    expect(extensionOf("dir.v2/file")).toBe("");
    expect(extensionOf(".env")).toBe("");
    expect(extensionOf("noext")).toBe("");
    expect(extensionOf("x.")).toBe("");
  });

  it("keeps text formats editable independently of their viewer", () => {
    expect(CARD_ROOTS).toEqual(["automation", "connector", "skill-card"]);
    for (const ext of [...TEXT_FILE_EXTENSIONS, "csv", "tsv", "json", "ndjson", "jsonl", "geojson"])
      expect(isTextFile("x." + ext), ext).toBe(true);
    for (const ext of ["xlsx", "mp4", "docx", "png", "pdf", "card", "zip"])
      expect(isTextFile("x." + ext)).toBe(false);
    expect(TEXT_FILE_EXTENSIONS).toEqual([
      ...MARKDOWN_EXTENSIONS,
      ...HTML_EXTENSIONS,
      ...CODE_EXTENSIONS,
      ...PLAIN_TEXT_EXTENSIONS,
      "jsonl",
      "ndjson",
      "geojson",
    ]);
  });

  it("the lists are exactly UI-SPEC § 3.2 and never overlap", () => {
    expect(MARKDOWN_EXTENSIONS).toEqual(["md", "markdown"]);
    expect(HTML_EXTENSIONS).toEqual(["html", "htm"]);
    expect(CODE_EXTENSIONS).toEqual([
      "json",
      "js",
      "mjs",
      "cjs",
      "jsx",
      "ts",
      "tsx",
      "css",
      "py",
      "rb",
      "go",
      "rs",
      "java",
      "kt",
      "sql",
      "sh",
      "yaml",
      "yml",
      "toml",
      "xml",
      "svg",
    ]);
    expect(PLAIN_TEXT_EXTENSIONS).toEqual(["txt", "log", "csv", "tsv", "ini", "cfg"]);
    expect(PDF_EXTENSIONS).toEqual(["pdf"]);
    expect(IMAGE_EXTENSIONS).toEqual(["png", "jpg", "jpeg", "gif", "webp", "avif"]);
    const all = [
      ...MARKDOWN_EXTENSIONS,
      ...HTML_EXTENSIONS,
      ...CODE_EXTENSIONS,
      ...PLAIN_TEXT_EXTENSIONS,
      ...PDF_EXTENSIONS,
      ...IMAGE_EXTENSIONS,
    ];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("FileRef refuses a sandbox path with `..`, a leading `/`, an empty path or over 1024 chars (D-02, principle 7)", () => {
  it("parses the four roots by stable ids and repo-relative paths", () => {
    expect(FILE_ROOTS).toEqual(["memory", "sandbox", "attachment", "saved"]);
    for (const ref of [
      { root: "memory", fileId: ID },
      { root: "sandbox", agentId: ID, path: "out/report.md" },
      { root: "attachment", attachmentId: ID },
      { root: "saved", savedFileId: ID },
    ]) {
      expect(FileRef.safeParse(ref).success, JSON.stringify(ref)).toBe(true);
    }
  });

  it.each([
    ["..", "../etc/passwd"],
    ["a dot-dot segment", "out/../../x"],
    ["a leading /", "/etc/passwd"],
    ["an empty path", ""],
    ["a path over 1024 chars", `${"a/".repeat(512)}b`],
    ["a backslash", "out\\x"],
  ])("refuses %s", (_label, path) => {
    expect(FileRef.safeParse({ root: "sandbox", agentId: ID, path }).success).toBe(false);
  });

  it("a memory ref needs a uuid; unknown roots and extra keys are refused", () => {
    expect(FileRef.safeParse({ root: "memory", fileId: "notes.md" }).success).toBe(false);
    expect(FileRef.safeParse({ root: "disk", fileId: ID }).success).toBe(false);
    expect(FileRef.safeParse({ root: "saved", savedFileId: ID, path: "/abs" }).success).toBe(false);
    expect(FileRef.safeParse({ root: "attachment", attachmentId: ID, agentId: ID2 }).success).toBe(false);
  });

  it("previews, send-to-chat and the message view carry only a FileRef", () => {
    expect(PreviewTokenRequest.safeParse({ ref: { root: "saved", savedFileId: ID } }).success).toBe(true);
    expect(PreviewTokenRequest.safeParse({ ref: { root: "sandbox", agentId: ID, path: "/x" } }).success).toBe(
      false,
    );
    expect(
      SendToChatRequest.safeParse({ ref: { root: "attachment", attachmentId: ID }, conversationId: ID2 })
        .success,
    ).toBe(true);
    const ref = { root: "attachment", attachmentId: ID } as const;
    expect(MessageFileRefView.safeParse({ readable: false }).success).toBe(true);
    expect(MessageFileRefView.safeParse({ readable: false, name: "secret.pdf" }).success).toBe(false);
    expect(
      MessageFileRefView.safeParse({ readable: true, root: "attachment", name: "a.pdf", ref, agentId: null })
        .success,
    ).toBe(true);
    // The root shown is the ref's own root.
    expect(
      MessageFileRefView.safeParse({ readable: true, root: "saved", name: "a.pdf", ref, agentId: null })
        .success,
    ).toBe(false);
  });
});

describe("parseSavedPath accepts folder `contracts/2026/` + name `offer (2).pdf` and refuses `../x`, an empty segment, a segment over 64 chars, depth over 8 (D-07, D-38)", () => {
  it("accepts a nested folder, the top folder and duplicate-style names", () => {
    expect(parseSavedPath("contracts/2026/", "offer (2).pdf")).toEqual({
      folder: "contracts/2026/",
      name: "offer (2).pdf",
    });
    expect(parseSavedPath("", "offer.pdf")).toEqual({ folder: "", name: "offer.pdf" });
    expect(parseSavedPath("a/b/c/d/e/f/g/", "x.txt").folder).toBe("a/b/c/d/e/f/g/");
  });

  it.each([
    ["../x", "x.txt"],
    ["../", "x.txt"],
    ["contracts//", "x.txt"],
    ["contracts", "x.txt"],
    ["/abs/", "x.txt"],
    [`${"s".repeat(65)}/`, "x.txt"],
    ["a/b/c/d/e/f/g/h/", "x.txt"],
    ["a\\b/", "x.txt"],
  ])("refuses folder %j with invalid_folder", (folder, name) => {
    expect(() => parseSavedPath(folder, name)).toThrow(SavedPathError);
    try {
      parseSavedPath(folder, name);
    } catch (e) {
      expect((e as SavedPathError).code).toBe("invalid_folder");
    }
  });

  it.each([
    ["../x"],
    [""],
    ["   "],
    ["a/b.txt"],
    ["a\\b.txt"],
    [".hidden"],
    [".."],
    ["x".repeat(256)],
    ["bad\u0000name.txt"],
    ["‮fdp.exe"],
  ])("refuses name %j with invalid_name", (name) => {
    expect(() => parseSavedPath("", name)).toThrow(SavedPathError);
    try {
      parseSavedPath("", name);
    } catch (e) {
      expect((e as SavedPathError).code).toBe("invalid_name");
    }
  });

  it("names are trimmed and NFC; the folder schema accepts '' and folders ending in /", () => {
    expect(SavedFileName.parse("  offer.pdf ")).toBe("offer.pdf");
    expect(SavedFileName.parse("café.txt")).toBe("café.txt");
    expect(SavedFolder.safeParse("").success).toBe(true);
    expect(SavedFolder.safeParse("x/").success).toBe(true);
    expect(SavedFolder.safeParse("x").success).toBe(false);
  });

  it("every sanitizeFilename output for hostile names is a valid Saved name (a saved attachment keeps its name)", () => {
    for (const hostile of [
      "‮fdp.exe",
      "a\u0000b\u001f.txt",
      "\u0085nel.txt",
      "a/b.txt",
      "a\\b.txt",
      "..",
      "...hidden.md",
      "  spaced   out .txt  ",
      "tab\tname.csv",
      `${"x".repeat(300)}.pdf`,
      "notes.",
      "‎⁦",
    ]) {
      const clean = sanitizeFilename(hostile);
      expect(SavedFileName.safeParse(clean).success, JSON.stringify([hostile, clean])).toBe(true);
    }
  });
});

describe('nextFreeName keeps the name, else adds " (2)", " (3)" before the extension (UI-SPEC § 4.5, CD-10)', () => {
  it("returns the name when free and the first free numbered name when taken", () => {
    expect(nextFreeName("draft.md", new Set())).toBe("draft.md");
    expect(nextFreeName("draft.md", new Set(["draft.md"]))).toBe("draft (2).md");
    expect(nextFreeName("draft.md", new Set(["draft.md", "draft (2).md"]))).toBe("draft (3).md");
    expect(nextFreeName("Makefile", new Set(["Makefile"]))).toBe("Makefile (2)");
    expect(nextFreeName(".env", new Set([".env"]))).toBe(".env (2)");
    expect(nextFreeName("a.tar.gz", new Set(["a.tar.gz"]))).toBe("a.tar (2).gz");
  });

  it("never grows past 255 characters: the stem is shortened, the extension kept", () => {
    const long = `${"x".repeat(252)}.md`;
    const next = nextFreeName(long, new Set([long]));
    expect(next.length).toBeLessThanOrEqual(255);
    expect(next.endsWith(" (2).md")).toBe(true);
  });
});

describe("FILE_SEND_EXTENSIONS is exactly md, markdown, txt, csv, tsv, json, html, htm (D-06)", () => {
  it("is the closed ordered list, all of them text files", () => {
    expect(FILE_SEND_EXTENSIONS).toEqual(["md", "markdown", "txt", "csv", "tsv", "json", "html", "htm"]);
    for (const ext of FILE_SEND_EXTENSIONS) expect(isTextFile(`f.${ext}`), ext).toBe(true);
  });
});

describe("AgentChannelFileSend refuses an empty name, a name with `/` or `\\`, a name over 255 chars (D-06)", () => {
  const body = { eventId: ID, agentId: ID2, name: "summary.md", content: "# Summary\n" };

  it("parses a strict cell body bound to the turn", () => {
    expect(AgentChannelFileSend.safeParse(body).success).toBe(true);
    expect(AgentChannelFileSend.safeParse({ ...body, conversationId: ID }).success).toBe(false);
    expect(AgentChannelFileSend.safeParse({ ...body, eventId: undefined }).success).toBe(false);
    expect(AgentChannelFileSend.safeParse({ ...body, agentId: "nova" }).success).toBe(false);
    expect(AgentChannelFileSend.safeParse({ ...body, content: undefined }).success).toBe(false);
  });

  it.each([[""], ["   "], ["out/summary.md"], ["out\\summary.md"], [`${"n".repeat(253)}.md`]])(
    "refuses name %j",
    (name) => {
      expect(AgentChannelFileSend.safeParse({ ...body, name }).success).toBe(false);
    },
  );

  it("caps the content at maxBytes UTF-16 units (the route re-checks bytes)", () => {
    expect(
      AgentChannelFileSend.safeParse({ ...body, content: "a".repeat(FILE_SEND_LIMITS.maxBytes) }).success,
    ).toBe(true);
    expect(
      AgentChannelFileSend.safeParse({ ...body, content: "a".repeat(FILE_SEND_LIMITS.maxBytes + 1) }).success,
    ).toBe(false);
  });

  it("the response is ok with ids and size, or a refusal code with its sentence", () => {
    expect(
      AgentChannelFileSendResponse.safeParse({ ok: true, attachmentId: ID, name: "summary.md", size: 10 })
        .success,
    ).toBe(true);
    expect(
      AgentChannelFileSendResponse.safeParse({
        ok: false,
        code: "turn_limit",
        sentence: FILE_SEND_SENTENCES.turn_limit,
      }).success,
    ).toBe(true);
    expect(AgentChannelFileSendResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(
      false,
    );
    expect(AgentChannelFileSendResponse.safeParse({ ok: false, code: "nope" }).success).toBe(false);
  });

  it("one fixed sentence per refusal, without placeholders", () => {
    expect(Object.keys(FILE_SEND_SENTENCES).sort()).toEqual([...FileSendRefusal.options].sort());
    for (const [code, sentence] of Object.entries(FILE_SEND_SENTENCES)) {
      expect(sentence.length, code).toBeGreaterThan(0);
      expect(sentence.length, code).toBeLessThanOrEqual(300);
      expect(sentence, code).not.toMatch(/[{}]/);
    }
    expect(FILE_SEND_SENTENCES.message_attachment_limit).toContain(String(MAX_ATTACHMENTS_PER_MESSAGE));
  });
});

describe("SecretWarning carries kinds, lines and masked samples and has no value field (D-26)", () => {
  const finding = {
    kind: "secret",
    severity: "block",
    source: "builtin",
    count: 1,
    samples: ["sk-…9f"],
    lines: [3],
  };

  it("parses findings without values and requires acknowledgeable", () => {
    expect(
      SecretWarning.safeParse({ code: "secret_detected", findings: [finding], acknowledgeable: true })
        .success,
    ).toBe(true);
    expect(SecretWarning.safeParse({ code: "secret_detected", findings: [finding] }).success).toBe(false);
    expect(
      SecretWarning.safeParse({
        code: "secret_detected",
        findings: [{ ...finding, value: "sk-live-123" }],
        acknowledgeable: true,
      }).success,
    ).toBe(false);
    expect(
      SecretWarning.safeParse({ code: "saved_name_taken", findings: [], acknowledgeable: false }).success,
    ).toBe(false);
  });
});

describe("SAVED_FILES_MAX_BYTES is 1 GiB and SAVED_FILES_MAX_COUNT 2000 (D-07)", () => {
  it("pins the Saved quota, FILE_LIMITS and FILE_SEND_LIMITS", () => {
    expect(SAVED_FILES_MAX_BYTES).toBe(1024 ** 3);
    expect(SAVED_FILES_MAX_COUNT).toBe(2000);
    expect(FILE_LIMITS).toEqual({
      textEditMaxBytes: 1_048_576,
      previewMaxBytes: 2_097_152,
      previewTokenTtlSeconds: 120,
      previewReMintSeconds: 100,
      uploadsPageSize: 50,
      refMaxChars: 1024,
    });
    expect(FILE_SEND_LIMITS).toEqual({
      perTurn: 5,
      perDay: 50,
      maxBytes: 1_048_576,
      bodyLimitBytes: 6_291_456,
    });
  });
});

describe("Saved DTOs, uploads, conflicts, sentences and the ids-only event", () => {
  it("CreateSavedFileRequest is an attachment copy or an edited copy bounded by the text edit limit", () => {
    expect(CreateSavedFileRequest.safeParse({ attachmentId: ID }).success).toBe(true);
    expect(
      CreateSavedFileRequest.safeParse({ fromAttachmentId: ID, content: "# x", name: "x.md", folder: "a/" })
        .success,
    ).toBe(true);
    expect(CreateSavedFileRequest.safeParse({ attachmentId: ID, content: "x" }).success).toBe(false);
    // 1 MiB of UTF-8: 524_289 two-byte characters is one byte over.
    expect(
      CreateSavedFileRequest.safeParse({ fromAttachmentId: ID, content: "é".repeat(524_289), name: "x.md" })
        .success,
    ).toBe(false);
    expect(
      CreateSavedFileRequest.safeParse({ fromAttachmentId: ID, content: "x", name: "a/x.md" }).success,
    ).toBe(false);
  });

  it("UpdateSavedFileRequest needs a field, and content needs expectedVersion", () => {
    expect(UpdateSavedFileRequest.safeParse({ name: "y.md" }).success).toBe(true);
    expect(UpdateSavedFileRequest.safeParse({ folder: "" }).success).toBe(true);
    expect(UpdateSavedFileRequest.safeParse({ content: "x", expectedVersion: 2 }).success).toBe(true);
    expect(UpdateSavedFileRequest.safeParse({ content: "x" }).success).toBe(false);
    expect(UpdateSavedFileRequest.safeParse({}).success).toBe(false);
    expect(UpdateSavedFileRequest.safeParse({ acknowledgeSecrets: true }).success).toBe(false);
    expect(UpdateSavedFileRequest.safeParse({ name: "y.md", owner: ID }).success).toBe(false);
  });

  it("SavedFile, UploadsQuery and VersionConflict", () => {
    expect(
      SavedFile.safeParse({
        id: ID,
        folder: "",
        name: "offer.pdf",
        size: 10,
        contentType: "application/pdf",
        sha256: "a".repeat(64),
        version: 1,
        createdAt: "2026-12-11T10:00:00.000Z",
        updatedAt: "2026-12-11T10:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(UploadsQuery.safeParse({ q: "x".repeat(200) }).success).toBe(true);
    expect(UploadsQuery.safeParse({ q: "x".repeat(201) }).success).toBe(false);
    expect(VersionConflict.safeParse({ code: "saved_version_conflict", currentVersion: 3 }).success).toBe(
      true,
    );
    expect(
      VersionConflict.safeParse({ code: "sandbox_version_conflict", currentVersion: "b".repeat(64) }).success,
    ).toBe(true);
  });

  it("FILE_SENTENCES carries the UI-SPEC wording for every phase code", () => {
    expect(FILE_SENTENCES.saved_files_full_bytes).toBe(
      "Your saved files are full ({limit}). Delete some to save this one.",
    );
    expect(FILE_SENTENCES.saved_files_full_count).toBe(
      "You have 2,000 saved files, the most you can keep. Delete some to save this one.",
    );
    expect(FILE_SENTENCES.file_not_found).toBe("This file isn't available anymore.");
    expect(FILE_SENTENCES.save_failed).toBe("Couldn't save to Files. Try again.");
    for (const code of [
      "saved_name_taken",
      "saved_version_conflict",
      "secret_detected",
      "text_too_large",
      "sandbox_version_conflict",
      "sandbox_target_exists",
      "sandbox_update_pending",
      "copy_not_supported",
    ] as const) {
      expect(FILE_SENTENCES[code].length, code).toBeGreaterThan(0);
    }
  });

  it("SavedFileEvent carries only savedFileId", () => {
    expect(SavedFileEvent.safeParse({ savedFileId: ID }).success).toBe(true);
    expect(SavedFileEvent.safeParse({ savedFileId: ID, name: "offer.pdf" }).success).toBe(false);
  });
});
