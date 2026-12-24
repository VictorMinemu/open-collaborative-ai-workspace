import type { MemoryFileMeta, MemoryScope, SandboxFileEntry, SavedFile, UploadItem } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  buildFilesTree,
  FILES_HOME_ID,
  type FilesNode,
  type FilesTreeInput,
  type FilesTreeModel,
  fileFullDate,
  fileShortDate,
  filesLevel,
  recentDocs,
  sandboxFolderPath,
  searchFilesTree,
} from "./files-tree";

/**
 * The Files tree's pure model (07.25-23, D-02, D-04, D-31, D-45, UI-SPEC § 2.2-2.5) with Sam's fixtures: Nova's
 * memory (Personal, Nova, a Sales unit), Nova's sandbox, two chat attachments and Saved files in nested folders.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NOVA = id(1);

function scope(
  n: number,
  kind: MemoryScope["kind"],
  label: string,
  unitKind: MemoryScope["unitKind"] = null,
) {
  return {
    id: id(n),
    kind,
    label,
    agentId: kind === "personal" || kind === "agent" ? NOVA : null,
    unitId: kind === "unit" ? id(800 + n) : null,
    unitKind,
    viewerCan: ["read"],
  } satisfies MemoryScope;
}

let fileSeq = 500;
function memFile(scopeId: string, path: string): MemoryFileMeta {
  fileSeq += 1;
  return {
    id: id(fileSeq),
    scopeId,
    path,
    version: 1,
    bytes: 10,
    updatedAt: "2026-10-13T10:00:00.000Z",
    updatedBy: { kind: "system", id: null, displayName: "Workspace", onBehalfOf: null },
  };
}

function entry(path: string, kind: "file" | "dir", size: number | null = null): SandboxFileEntry {
  const name = path.split("/").at(-1) ?? path;
  return { path, name, kind, size, modifiedAt: "2026-12-01T10:00:00.000Z", hidden: name.startsWith(".") };
}

function upload(n: number, filename: string, title: string | null, createdAt: string): UploadItem {
  return {
    attachmentId: id(n),
    filename,
    contentType: "application/octet-stream",
    size: 1000,
    createdAt,
    conversationId: id(n + 100),
    conversationTitle: title,
    messageId: id(n + 200),
  };
}

function saved(n: number, folder: string, name: string, size = 2048): SavedFile {
  return {
    id: id(n),
    folder,
    name,
    size,
    contentType: "application/pdf",
    sha256: "a".repeat(64),
    version: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

const PERSONAL = scope(10, "personal", "Personal");
const NOVA_SCOPE = scope(11, "agent", "Nova");
const SALES = scope(12, "unit", "Sales", "department");

const NOW = new Date("2026-12-11T15:00:00.000Z");

function input(over: Partial<FilesTreeInput> = {}): FilesTreeInput {
  return {
    agentId: NOVA,
    agentName: "Nova",
    memory: {
      status: "ready",
      scopes: [SALES, NOVA_SCOPE, PERSONAL],
      files: {
        [PERSONAL.id]: [memFile(PERSONAL.id, "MEMORY.md"), memFile(PERSONAL.id, "notes/plan-ideas.md")],
        [NOVA_SCOPE.id]: [memFile(NOVA_SCOPE.id, "MEMORY.md")],
        [SALES.id]: [memFile(SALES.id, "MEMORY.md"), memFile(SALES.id, "plans/q3-plan.md")],
      },
    },
    sandbox: {
      state: "running",
      folders: {
        "": [entry("notes.md", "file", 2048), entry("reports", "dir"), entry(".env", "file", 10)],
        reports: [entry("reports/sales.csv", "file", 12288), entry("reports/q3-plan.md", "file", 2048)],
      },
    },
    uploads: {
      status: "ready",
      items: [
        upload(
          30,
          "supplier-plan-draft-with-a-very-long-name-v2.pdf",
          "Supplier contract",
          "2026-12-11T10:42:00.000Z",
        ),
        upload(31, "photo.png", null, "2026-12-03T09:00:00.000Z"),
      ],
      hasMore: false,
    },
    saved: {
      status: "ready",
      files: [
        saved(40, "", "offer.pdf"),
        saved(41, "contracts/", "plan-terms.pdf"),
        saved(42, "contracts/2026/", "plan-2026.pdf"),
      ],
    },
    expanded: [],
    now: NOW,
    ...over,
  };
}

const node = (model: FilesTreeModel, nodeId: string): FilesNode => {
  const n = model.nodes.get(nodeId);
  if (!n) throw new Error(`no node ${nodeId}`);
  return n;
};
const children = (model: FilesTreeModel, nodeId: string) =>
  (node(model, nodeId).children ?? []).map((c) => node(model, c));
const labels = (model: FilesTreeModel, nodeId: string) => children(model, nodeId).map((c) => c.label);

describe("recentDocs", () => {
  it("orders visible attachments and saved files by date, preserving source context", () => {
    const data = input();
    const recent = recentDocs(data, buildFilesTree(data));
    expect(recent.map((row) => row.source)).toEqual([
      "Supplier contract",
      "Nova",
      "Saved",
      "Saved / contracts",
      "Saved / contracts/2026",
    ]);
    expect(recent[0]?.node.locator?.ref).toBe(id(30));
    expect(recent[2]?.node.locator?.ref).toBe(id(40));
  });

  it("drops stale entries and shows only the six latest documents", () => {
    const data = input();
    data.uploads.status = "error";
    data.saved.files = Array.from({ length: 8 }, (_, i) => saved(60 + i, "", "notes.pdf"));
    const recent = recentDocs(data, buildFilesTree(data));
    expect(recent).toHaveLength(6);
    expect(recent.every((row) => row.node.root === "saved")).toBe(true);
  });
});

describe("buildFilesTree roots", () => {
  it("the Sandbox root is absent when the sandbox answer is absent", () => {
    const model = buildFilesTree(input({ sandbox: null }));
    expect(model.rootIds).toEqual(["root:uploads", "root:memory"]);
    for (const n of model.nodes.values()) {
      expect(n.label).not.toContain("Sandbox");
      expect(n.accessibleName).not.toContain("Sandbox");
      expect(n.accessibleName).not.toContain("sandbox");
      expect(n.root).not.toBe("sandbox");
    }
  });

  it("drops Memory the same way and always keeps Uploads", () => {
    const model = buildFilesTree(input({ memory: null, sandbox: null }));
    expect(model.rootIds).toEqual(["root:uploads"]);
    expect([...model.nodes.values()].some((n) => n.root === "memory")).toBe(false);
    expect(buildFilesTree(input()).rootIds).toEqual(["root:uploads", "root:sandbox", "root:memory"]);
  });

  it("roots carry their heading data", () => {
    const model = buildFilesTree(input());
    expect(node(model, "root:memory")).toMatchObject({ kind: "root", root: "memory", label: "Memory" });
    expect(node(model, "root:sandbox")).toMatchObject({
      kind: "root",
      root: "sandbox",
      accessibleName: "Sandbox",
    });
    expect(node(model, "root:sandbox").badge).toBeUndefined();
    expect(labels(model, "root:uploads")).toEqual(["In chats", "Saved"]);
    expect(node(model, "group:attachment")).toMatchObject({ kind: "group", root: "attachment" });
    expect(node(model, "group:saved")).toMatchObject({ kind: "group", root: "saved" });
  });

  it("distinguishes instructions, notes and profile while preserving raw paths and imported names", () => {
    const files = ["AGENTS.md", "recent/entry.md", "recent/AGENTS.md", "PROFILE.md"].map((path) =>
      memFile(PERSONAL.id, path),
    );
    const model = buildFilesTree(
      input({
        memory: {
          status: "ready",
          scopes: [PERSONAL],
          files: {
            [PERSONAL.id]: [...files, { ...memFile(PERSONAL.id, "MEMORY.md"), outsideContent: true }],
          },
        },
      }),
    );
    const entry = (path: string) => node(model, `memory:${PERSONAL.id}/${path}`);
    expect(entry("AGENTS.md")).toMatchObject({ name: "AGENTS.md", label: "Agent instructions" });
    expect(entry("recent/").label).toBe("Recent notes");
    expect(entry("recent/AGENTS.md").label).toBe("AGENTS.md");
    expect(entry("PROFILE.md").label).toBe("Profile");
    expect(entry("MEMORY.md").label).toBe("MEMORY.md");
  });

  it("memory follows /memory: scope order, root file first, folders before files, locators per file", () => {
    const model = buildFilesTree(input());
    expect(labels(model, "root:memory")).toEqual(["Personal", "Nova", "Sales"]);
    const personal = node(model, `memory:${PERSONAL.id}/`);
    expect(personal).toMatchObject({ kind: "scope", ref: `${PERSONAL.id}/`, scope: PERSONAL });
    expect(personal.accessibleName).toBe("You and Personal, private memory");
    expect(labels(model, personal.id)).toEqual(["Long-term memory", "notes"]);
    const notes = node(model, `memory:${PERSONAL.id}/notes/`);
    expect(notes).toMatchObject({
      kind: "folder",
      accessibleName: "notes, folder",
      ref: `${PERSONAL.id}/notes/`,
    });
    const idea = node(model, `memory:${PERSONAL.id}/notes/plan-ideas.md`);
    expect(idea.locator).toEqual({
      root: "memory",
      agentId: NOVA,
      ref: `${PERSONAL.id}/notes/plan-ideas.md`,
    });
    expect(idea.parent).toBe(notes.id);
  });

  it("a scope whose list has not arrived shows Loading…, memory loading and error are one status row", () => {
    const pending = buildFilesTree(input({ memory: { status: "ready", scopes: [PERSONAL], files: {} } }));
    expect(children(pending, `memory:${PERSONAL.id}/`).map((c) => [c.kind, c.label])).toEqual([
      ["status", "Loading…"],
    ]);
    const loading = buildFilesTree(input({ memory: { status: "loading", scopes: [], files: {} } }));
    expect(children(loading, "root:memory").map((c) => [c.kind, c.tone])).toEqual([["status", "loading"]]);
    const failed = buildFilesTree(input({ memory: { status: "error", scopes: [], files: {} } }));
    expect(children(failed, "root:memory").map((c) => [c.label, c.tone, c.retry])).toEqual([
      ["Couldn't load memory.", "error", true],
    ]);
  });
});

describe("buildFilesTree imported memory files (07.26 D-17; UI-SPEC § 5.1)", () => {
  const flagged = (): FilesTreeInput =>
    input({
      memory: {
        status: "ready",
        scopes: [PERSONAL],
        files: {
          [PERSONAL.id]: [
            { ...memFile(PERSONAL.id, "imported/notes.md"), outsideContent: true },
            memFile(PERSONAL.id, "imported/plan.md"),
          ],
        },
      },
    });

  it("a flagged memory file has the Imported badge and ', imported' in its accessible name; its sibling none", () => {
    const model = buildFilesTree(flagged());
    const notes = node(model, `memory:${PERSONAL.id}/imported/notes.md`);
    expect(notes.badge).toEqual({ text: "Imported", tone: "warning", testId: "file-imported" });
    expect(notes.label).toBe("notes.md");
    expect(notes.accessibleName).toBe("notes.md, imported");
    const plan = node(model, `memory:${PERSONAL.id}/imported/plan.md`);
    expect(plan.badge).toBeUndefined();
    expect(plan.accessibleName).toBe("plan.md");
  });

  it("search results of the flagged file carry the same badge, others none", () => {
    const model = buildFilesTree(flagged());
    const memory = searchFilesTree(model, "imp").groups.find((g) => g.root === "memory");
    expect(memory).toBeUndefined();
    const res = searchFilesTree(model, ".md").groups.find((g) => g.root === "memory");
    expect(res?.results.map((r) => [r.name, r.badge])).toEqual([
      ["notes.md", { text: "Imported", tone: "warning", testId: "file-imported" }],
      ["plan.md", undefined],
    ]);
    const uploads = searchFilesTree(model, "plan").groups.find((g) => g.root === "uploads");
    for (const r of uploads?.results ?? []) expect(r.badge).toBeUndefined();
  });
});

describe("buildFilesTree sandbox states", () => {
  const withState = (state: NonNullable<FilesTreeInput["sandbox"]>["state"], folders = {}) =>
    buildFilesTree(input({ sandbox: { state, folders } }));

  it("asleep keeps the root with its state and its loaded files", () => {
    const model = buildFilesTree(
      input({ sandbox: { state: "stopped", folders: { "": [entry("notes.md", "file", 2048)] } } }),
    );
    expect(model.rootIds).toContain("root:sandbox");
    const root = node(model, "root:sandbox");
    expect(root.badge).toEqual({ text: "Asleep", tone: "outline" });
    expect(root.accessibleName).toBe("Sandbox, asleep");
    expect(labels(model, "root:sandbox")).toEqual(["notes.md"]);
  });

  it("each other state has its sentence", () => {
    const status = (m: FilesTreeModel) => children(m, "root:sandbox").map((c) => [c.kind, c.label]);
    expect(status(withState("starting"))).toEqual([["status", "Waking the sandbox…"]]);
    expect(node(withState("starting"), "root:sandbox").badge).toEqual({ text: "Starting…", tone: "outline" });
    expect(status(withState("absent"))).toEqual([["status", "No sandbox files yet."]]);
    expect(status(withState("error"))).toEqual([["status", "Couldn't load Nova's sandbox."]]);
    expect(children(withState("error"), "root:sandbox")[0]?.retry).toBe(true);
    expect(status(withState("timeout"))).toEqual([["status", "Nova's sandbox didn't wake up."]]);
    expect(children(withState("timeout"), "root:sandbox")[0]?.retry).toBe(true);
    expect(node(withState("disk_full"), "root:sandbox").badge).toEqual({ text: "Full", tone: "warning" });
    expect(status(withState("running"))).toEqual([["status", "Loading…"]]);
  });

  it("lists loaded folders first, sizes as text, hidden files dimmed, unloaded folders loading", () => {
    const model = buildFilesTree(input());
    expect(labels(model, "root:sandbox")).toEqual(["reports", ".env", "notes.md"]);
    const reports = node(model, "sandbox:reports/");
    expect(reports).toMatchObject({ kind: "folder", ref: "reports/", accessibleName: "reports, folder" });
    expect(sandboxFolderPath(reports)).toBe("reports");
    expect(sandboxFolderPath(node(model, "root:sandbox"))).toBe("");
    const plan = node(model, "sandbox:reports/q3-plan.md");
    expect(plan).toMatchObject({
      accessibleName: "q3-plan.md, 2 KB",
      trailing: "2 KB",
      ref: "reports/q3-plan.md",
    });
    expect(plan.locator).toEqual({ root: "sandbox", agentId: NOVA, ref: "reports/q3-plan.md" });
    expect(node(model, "sandbox:.env").hidden).toBe(true);
    const unloaded = buildFilesTree(
      input({ sandbox: { state: "running", folders: { "": [entry("data", "dir")] } } }),
    );
    expect(labels(unloaded, "sandbox:data/")).toEqual(["Loading…"]);
  });

  it("an expanded folder shows the open icon", () => {
    const model = buildFilesTree(input({ expanded: ["sandbox:reports/"] }));
    expect(node(model, "sandbox:reports/").icon).toBe("folder-open");
    expect(node(buildFilesTree(input()), "sandbox:reports/").icon).toBe("folder");
  });
});

describe("buildFilesTree uploads", () => {
  it("Saved folders nest from folder strings", () => {
    const model = buildFilesTree(input());
    expect(labels(model, "group:saved")).toEqual(["contracts", "offer.pdf"]);
    const contracts = node(model, "saved:contracts/");
    expect(contracts).toMatchObject({
      kind: "folder",
      ref: "contracts/",
      accessibleName: "contracts, folder",
    });
    expect(labels(model, "saved:contracts/")).toEqual(["2026", "plan-terms.pdf"]);
    const y2026 = node(model, "saved:contracts/2026/");
    expect(y2026).toMatchObject({ ref: "contracts/2026/", accessibleName: "2026, folder" });
    const terms = node(model, `saved:${id(41)}`);
    expect(terms).toMatchObject({
      ref: id(41),
      accessibleName: "plan-terms.pdf, 2 KB",
      parent: contracts.id,
    });
    expect(terms.locator).toEqual({ root: "saved", agentId: NOVA, ref: id(41) });
    expect(labels(model, "saved:contracts/2026/")).toEqual(["plan-2026.pdf"]);
  });

  it("an empty Saved list says so; loading and error have their rows", () => {
    const empty = buildFilesTree(input({ saved: { status: "ready", files: [] } }));
    expect(labels(empty, "group:saved")).toEqual(["Nothing saved yet."]);
    const failed = buildFilesTree(input({ saved: { status: "error", files: [] } }));
    expect(children(failed, "group:saved").map((c) => [c.label, c.retry])).toEqual([
      ["Couldn't load your saved files.", true],
    ]);
  });

  it("In chats lists attachments newest first with a Show 50 more row", () => {
    const model = buildFilesTree(input({ uploads: { ...input().uploads, hasMore: true } }));
    const rows = children(model, "group:attachment");
    expect(rows.map((r) => r.kind)).toEqual(["file", "file", "more"]);
    const [first, second, more] = rows;
    expect(first?.label).toBe("supplier-plan-draft-with-a-ve…v2.pdf");
    expect(first?.label.length).toBeLessThanOrEqual(36);
    expect(first?.name).toBe("supplier-plan-draft-with-a-very-long-name-v2.pdf");
    expect(first?.accessibleName).toBe(
      `supplier-plan-draft-with-a-very-long-name-v2.pdf, from «Supplier contract», ${fileFullDate("2026-12-11T10:42:00.000Z")}`,
    );
    expect(first?.trailing).toBe(fileShortDate("2026-12-11T10:42:00.000Z", NOW));
    expect(first?.locator).toEqual({ root: "attachment", agentId: NOVA, ref: id(30) });
    // The DM has no title: it is the chat with the agent.
    expect(second?.accessibleName).toContain("from «Nova»");
    expect(more).toMatchObject({ kind: "more", label: "Show 50 more", root: "attachment" });
  });

  it("In chats empty and error", () => {
    const empty = buildFilesTree(input({ uploads: { status: "ready", items: [], hasMore: false } }));
    expect(labels(empty, "group:attachment")).toEqual(["No files in your chats with Nova yet."]);
    const failed = buildFilesTree(input({ uploads: { status: "error", items: [], hasMore: false } }));
    expect(labels(failed, "group:attachment")).toEqual(["Couldn't load your chat files."]);
  });

  it("short dates: today the time, this year day and month, else with the year", () => {
    expect(fileShortDate("2026-12-11T10:42:00.000Z", NOW)).toMatch(/^\d{2}:\d{2}$/u);
    expect(fileShortDate("2026-12-03T12:00:00.000Z", NOW)).toBe("3 Dec");
    expect(fileShortDate("2025-12-03T12:00:00.000Z", NOW)).toBe("3 Dec 2025");
  });

  it("names are data only: markup stays text", () => {
    const model = buildFilesTree(
      input({ saved: { status: "ready", files: [saved(43, "", "<img src=x onerror=alert(1)>.txt")] } }),
    );
    expect(node(model, `saved:${id(43)}`).label).toBe("<img src=x onerror=alert(1)>.txt");
  });
});

describe("searchFilesTree", () => {
  const chatAnswer = {
    status: "ready" as const,
    items: [upload(30, "plan-draft.pdf", "Supplier contract", "2026-12-11T10:42:00.000Z")],
  };

  it("finds the display label and real filename without changing the memory locator", () => {
    const model = buildFilesTree(input());
    const find = (query: string) => searchFilesTree(model, query).groups[0]?.results[0];
    expect(find("long-term")?.name).toBe("Long-term memory");
    expect(find("memory.md")?.name).toBe("MEMORY.md");
    expect(find("long-term")?.locator).toEqual(find("memory.md")?.locator);
  });

  it("search groups by root", () => {
    const model = buildFilesTree(input());
    const res = searchFilesTree(model, "plan", chatAnswer);
    expect(res.empty).toBe(false);
    expect(res.groups.map((g) => g.label)).toEqual(["Uploads", "Sandbox", "Memory"]);
    const [uploads, sandbox, memory] = res.groups;
    expect(memory?.results.map((r) => [r.name, r.folder])).toEqual([
      ["plan-ideas.md", "Personal › notes"],
      ["q3-plan.md", "Sales › plans"],
    ]);
    expect(memory?.results[0]?.match).toEqual([0, 4]);
    expect(memory?.results[1]?.match).toEqual([3, 7]);
    expect(memory?.note).toBeUndefined();
    expect(sandbox?.results.map((r) => [r.name, r.folder])).toEqual([["q3-plan.md", "reports"]]);
    expect(sandbox?.note).toBe("Only folders you've opened are searched.");
    expect(uploads?.results.map((r) => [r.name, r.folder])).toEqual([
      ["plan-draft.pdf", "in «Supplier contract»"],
      ["plan-2026.pdf", "Saved › contracts › 2026"],
      ["plan-terms.pdf", "Saved › contracts"],
    ]);
    expect(uploads?.results[0]?.locator).toEqual({ root: "attachment", agentId: NOVA, ref: id(30) });
    expect(uploads?.results[2]?.locator).toEqual({ root: "saved", agentId: NOVA, ref: id(41) });
  });

  it("matches case-insensitively and never searches a root the model does not hold", () => {
    const model = buildFilesTree(input({ sandbox: null }));
    const res = searchFilesTree(model, "PLAN");
    expect(res.groups.map((g) => g.label)).toEqual(["Uploads", "Memory"]);
    expect(res.groups.flatMap((g) => g.results).every((r) => r.root !== "sandbox")).toBe(true);
  });

  it("pending and error chat answers show in the Uploads group; the other groups still show", () => {
    const model = buildFilesTree(input());
    const pending = searchFilesTree(model, "zzz", { status: "pending", items: [] });
    expect(pending.empty).toBe(false);
    expect(pending.groups.map((g) => [g.label, g.status])).toEqual([["Uploads", "pending"]]);
    const failed = searchFilesTree(model, "plan", { status: "error", items: [] });
    expect(failed.groups.map((g) => [g.label, g.status])).toEqual([
      ["Uploads", "error"],
      ["Sandbox", "ready"],
      ["Memory", "ready"],
    ]);
  });

  it("more than 50 matches in a root keep 50 and set capped", () => {
    const many = Array.from({ length: 60 }, (_, i) => saved(1000 + i, "", `plan-${i}.pdf`));
    const model = buildFilesTree(input({ saved: { status: "ready", files: many } }));
    const uploads = searchFilesTree(model, "plan").groups.find((g) => g.root === "uploads");
    expect(uploads?.results).toHaveLength(50);
    expect(uploads?.capped).toBe(true);
    const memory = searchFilesTree(model, "plan").groups.find((g) => g.root === "memory");
    expect(memory?.capped).toBe(false);
  });

  it("no match anywhere sets empty; a blank query has no groups", () => {
    const model = buildFilesTree(input());
    expect(searchFilesTree(model, "zzz", { status: "ready", items: [] })).toEqual({
      groups: [],
      empty: true,
    });
    expect(searchFilesTree(model, "   ")).toEqual({ groups: [], empty: false });
  });
});

describe("filesLevel", () => {
  it("level 0 lists the roots with their second lines and backs to All chats", () => {
    const model = buildFilesTree(input({ sandbox: { state: "stopped", folders: {} } }));
    const level = filesLevel(model, null);
    expect(level).toMatchObject({ title: "Docs", backId: null, backLabel: "All chats" });
    expect(level.rows.map((r) => [r.label, r.detail])).toEqual([
      ["Uploads", "In chats · Saved"],
      ["Sandbox", "Asleep"],
      ["Memory", "3 places"],
    ]);
    expect(filesLevel(model, FILES_HOME_ID).rows).toHaveLength(3);
    const running = filesLevel(buildFilesTree(input()), null);
    expect(running.rows[1]?.detail).toBe("Files");
    const one = buildFilesTree(input({ memory: { status: "ready", scopes: [PERSONAL], files: {} } }));
    expect(filesLevel(one, null).rows[2]?.detail).toBe("1 place");
  });

  it("a folder level is titled with its name and backs to its parent", () => {
    const model = buildFilesTree(input());
    const level = filesLevel(model, "sandbox:reports/");
    expect(level).toMatchObject({ title: "reports", backId: "root:sandbox", backLabel: "Back to Sandbox" });
    expect(level.rows.map((r) => r.label)).toEqual(["q3-plan.md", "sales.csv"]);
    expect(level.rows[0]?.detail).toBe("2 KB");
    const root = filesLevel(model, "root:sandbox");
    expect(root).toMatchObject({ title: "Sandbox", backId: FILES_HOME_ID, backLabel: "Back to Docs" });
    const uploads = filesLevel(model, "group:attachment");
    expect(uploads.rows[0]?.detail).toBe(
      `in «Supplier contract» · ${fileShortDate("2026-12-11T10:42:00.000Z", NOW)}`,
    );
  });

  it("an unknown level falls back to level 0", () => {
    const model = buildFilesTree(input());
    expect(filesLevel(model, "sandbox:gone/").title).toBe("Docs");
  });
});

describe("virtual file roots", () => {
  it("adds only readable roots after Memory and keeps cards out of byte operations", () => {
    const model = buildFilesTree(
      input({
        cards: {
          automation: [
            {
              id: id(81),
              title: "Weekly invoices",
              kind: "automation",
              ref: { id: id(81), root: "automation", agentId: NOVA },
              trailing: { kind: "schedule", value: "Paused" },
            },
          ],
          connector: [],
        },
      }),
    );
    expect(model.rootIds.slice(-3)).toEqual(["root:memory", "root:automation", "root:connector"]);
    const [row] = children(model, "root:automation");
    expect(row).toMatchObject({
      name: "Weekly invoices.card",
      accessibleName: "Weekly invoices, card, Paused",
      cardRef: { id: id(81) },
    });
    expect(row?.locator).toBeUndefined();
    expect(labels(model, "root:connector")).toEqual(["No connectors."]);
    expect(model.nodes.has("root:skill-card")).toBe(false);
  });
  it("builds effective skill folders with SKILL.md as the card", () => {
    const ref = { id: id(82), root: "skill-card", agentId: NOVA } as const;
    const model = buildFilesTree(
      input({
        cards: {
          "skill-card": [
            {
              id: ref.id,
              title: "Reports",
              kind: "skill",
              ref,
              trailing: { kind: "version", value: "1.0.0" },
            },
          ],
        },
        skillFiles: { [ref.id]: ["SKILL.md", "notes/guide.md"] },
      }),
    );
    const folder = "skill-folder:" + ref.id;
    expect(labels(model, "root:skill-card")).toEqual(["Reports"]);
    expect(children(model, folder)[0]).toMatchObject({ label: "SKILL.md", cardRef: ref, trailing: "card" });
    expect(children(model, folder)[1]).toMatchObject({ skillPath: "notes/guide.md", cardRef: ref });
  });
});
