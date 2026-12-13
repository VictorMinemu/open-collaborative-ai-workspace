import { describe, expect, it } from "vitest";
import {
  askTarget,
  FILE_REASONS,
  type FileAction,
  type FileActionId,
  type FileHostContext,
  type FileItem,
  fileActions,
  isFilesItem,
  isSkillItem,
  viewerActionContext,
} from "./file-actions";
import { type SkillFileLocator, skillFileRef } from "./file-refs";
import { ROOT_FILE_NOTE } from "./memory-edit";

/**
 * 07.25-11 Task 1 (D-21, D-22, D-28, D-32, D-41, D-44; UI-SPEC § 11.1-11.3, § 9.1-9.2, R6, R21): one pure model decides
 * every file action in every place, in D-21's order, hidden where it does not apply and disabled with its reason
 * sentence where it applies but cannot run. Presentation only (T-0725-11-I): the API decides every act again.
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ATT = "01a11635-d6e7-7c87-9f17-0000000000f1";
const SAVED = "01a11635-d6e7-7c87-9f17-0000000000f2";
const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const MSG = "01a11635-d6e7-7c87-9f17-0000000000d1";

const NOVA = { id: BOT, name: "Nova", personal: true, enabled: true };

const base = {
  size: 1200,
  contentType: "text/markdown",
  viewerKind: "markdown" as const,
  version: null,
  location: [],
  editable: false,
  canChange: true,
  readOnly: false,
  agent: NOVA,
};

const attachment = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "attachment", agentId: BOT, ref: ATT },
  name: "notes.md",
  canChange: false,
  readOnly: true,
  message: { conversationId: CHAT, messageId: MSG, title: "Supplier contract" },
  ...over,
});

const sandbox = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "sandbox", agentId: BOT, ref: "reports/q3.md" },
  name: "q3.md",
  editable: true,
  ...over,
});

const memory = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "memory", agentId: BOT, ref: `${SCOPE}/notes/a.md` },
  name: "a.md",
  editable: true,
  ...over,
});

const saved = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "saved", agentId: BOT, ref: SAVED },
  name: "notes.txt",
  contentType: "text/plain",
  viewerKind: "text",
  editable: true,
  ...over,
});

const ctx = (over: Partial<FileHostContext> = {}): FileHostContext => ({
  host: "files",
  inViewer: false,
  dockShowsIt: false,
  windows: true,
  messageId: null,
  memoryOn: true,
  savedFull: false,
  hasPersonalAgent: true,
  openedFrom: null,
  ...over,
});

const ids = (actions: readonly FileAction[]) => actions.map((a) => a.id);
const find = (actions: readonly FileAction[], id: FileActionId) => actions.find((a) => a.id === id);
const enabled = { enabled: true };
const off = (reason: string) => ({ enabled: false, reason });

describe("fileActions › Uploads › In chats (attachment)", () => {
  it("In chats: Rename…, Move…, Delete… disabled with Part of a message.", () => {
    const actions = fileActions(attachment(), ctx());
    for (const id of ["rename", "move", "delete"] as const) {
      expect(find(actions, id)).toEqual({ id, ...off("Part of a message.") });
    }
    expect(find(actions, "save")).toEqual({ id: "save", ...enabled });
    expect(find(actions, "send")).toEqual({ id: "send", ...enabled });
    expect(FILE_REASONS.partOfMessage).toBe("Part of a message.");
  });

  it("order is D-21's with Go to message and Copy path at their group's end", () => {
    expect(ids(fileActions(attachment(), ctx()))).toEqual([
      "open",
      "panel",
      "window",
      "go",
      "download",
      "ask",
      "save",
      "memory",
      "send",
      "rename",
      "move",
      "delete",
    ]);
    expect(ids(fileActions(memory(), ctx()))).toEqual([
      "open",
      "panel",
      "window",
      "download",
      "ask",
      "send",
      "copy-path",
      "rename",
      "move",
      "delete",
    ]);
  });

  it("Go to message is absent inside that message, and on files that are not attachments", () => {
    expect(find(fileActions(attachment(), ctx({ host: "chat", messageId: MSG })), "go")).toBeUndefined();
    expect(find(fileActions(attachment(), ctx({ host: "chat", messageId: CHAT })), "go")).toEqual({
      id: "go",
      ...enabled,
    });
    expect(find(fileActions(saved(), ctx()), "go")).toBeUndefined();
    expect(find(fileActions(sandbox(), ctx()), "go")).toBeUndefined();
  });

  it("Save to Files: needs a personal agent, room in Saved, and a live file", () => {
    expect(find(fileActions(attachment(), ctx({ hasPersonalAgent: false })), "save")).toEqual({
      id: "save",
      ...off("Files needs a personal agent. Create one in Agent."),
    });
    expect(find(fileActions(attachment(), ctx({ savedFull: true })), "save")).toEqual({
      id: "save",
      ...off("Your saved files are full. Delete some to save more."),
    });
  });

  it("a deleted file disables every action except open, panel, window and download", () => {
    const actions = fileActions(attachment({ deleted: true }), ctx());
    for (const a of actions) {
      if (["open", "panel", "window", "download"].includes(a.id)) expect(a).toEqual({ id: a.id, ...enabled });
      else expect(a).toEqual({ id: a.id, ...off("This file was deleted.") });
    }
    expect(ids(actions)).toContain("go");
  });
});

describe("fileActions › Sandbox and Memory (D-44: only Garage objects are copied)", () => {
  it("sandbox and memory: Save to Files and Send to a chat are Garage-only copies (D-44) with the § 11.3 reasons", () => {
    const sb = fileActions(sandbox(), ctx());
    expect(find(sb, "save")).toEqual({
      id: "save",
      ...off("Only chat files can be saved here. Ask Nova to send it in a chat."),
    });
    expect(find(sb, "send")).toEqual({
      id: "send",
      ...off("Only chat and saved files can be sent. Ask Nova to send it in a chat."),
    });
    const mem = fileActions(memory(), ctx());
    expect(find(mem, "save")).toBeUndefined();
    expect(find(mem, "send")).toEqual({
      id: "send",
      ...off("Memory files can't be sent. Open it and copy the text."),
    });
  });

  it("the sandbox's change actions are enabled for the people who manage it", () => {
    const sb = fileActions(sandbox(), ctx({ host: "sandbox-tab" }));
    for (const id of ["rename", "move", "delete"] as const) expect(find(sb, id)).toEqual({ id, ...enabled });
    expect(find(sb, "copy-path")).toBeUndefined();
  });

  it("memory without write: Rename/Move/Delete disabled with You can read this file but not change it.", () => {
    const actions = fileActions(memory({ readOnly: true, canChange: false, editable: false }), ctx());
    for (const id of ["rename", "move", "delete"] as const) {
      expect(find(actions, id)).toEqual({ id, ...off("You can read this file but not change it.") });
    }
    expect(find(actions, "copy-path")).toEqual({ id: "copy-path", ...enabled });
    expect(ids(actions).some((id) => String(id).toLowerCase().includes("propose"))).toBe(false);
  });

  it("the memory root file keeps the existing note on Rename, Move and Delete", () => {
    const root = memory({
      locator: { root: "memory", agentId: BOT, ref: `${SCOPE}/MEMORY.md` },
      name: "MEMORY.md",
    });
    const actions = fileActions({ ...root, rootFile: true }, ctx());
    for (const id of ["rename", "move", "delete"] as const)
      expect(find(actions, id)).toEqual({ id, ...off(ROOT_FILE_NOTE) });
  });

  it("memory with write: everything it has is enabled", () => {
    for (const a of fileActions(memory(), ctx())) {
      if (a.id === "send") continue;
      expect(a).toEqual({ id: a.id, ...enabled });
    }
  });
});

describe("fileActions › Mark as reviewed (07.26 D-17; UI-SPEC § 5.2, R11)", () => {
  const change = (actions: readonly FileAction[]) =>
    ids(actions).filter((id) => ["review", "rename", "move", "delete"].includes(id));

  it("review is first in the change group only for an owner's flagged memory file", () => {
    const flagged = fileActions(memory({ outsideContent: true }), ctx());
    expect(change(flagged)).toEqual(["review", "rename", "move", "delete"]);
    expect(ids(flagged).slice(-4)).toEqual(["review", "rename", "move", "delete"]);
    expect(find(flagged, "review")).toEqual({ id: "review", ...enabled });

    expect(find(fileActions(memory(), ctx()), "review")).toBeUndefined();
    expect(find(fileActions(memory({ outsideContent: false }), ctx()), "review")).toBeUndefined();
  });

  it("a flagged file the viewer can only read: review disabled with You can read this memory but not change it.", () => {
    const reader = memory({ outsideContent: true, canChange: false, readOnly: true, editable: false });
    expect(find(fileActions(reader, ctx()), "review")).toEqual({
      id: "review",
      ...off("You can read this memory but not change it."),
    });
    expect(FILE_REASONS.reviewReadOnly).toBe("You can read this memory but not change it.");
  });

  it("the flagged root file can be reviewed (it is never renamed, moved or deleted)", () => {
    const root = memory({
      locator: { root: "memory", agentId: BOT, ref: `${SCOPE}/MEMORY.md` },
      name: "MEMORY.md",
      rootFile: true,
      outsideContent: true,
    });
    const actions = fileActions(root, ctx());
    expect(find(actions, "review")).toEqual({ id: "review", ...enabled });
    expect(find(actions, "rename")).toEqual({ id: "rename", ...off(ROOT_FILE_NOTE) });
  });

  it("Saved, sandbox and attachment items never offer review, even when flagged", () => {
    for (const item of [
      saved({ outsideContent: true }),
      sandbox({ outsideContent: true }),
      attachment({ outsideContent: true }),
    ]) {
      expect(find(fileActions(item, ctx()), "review")).toBeUndefined();
    }
  });

  it("a deleted flagged file: review disabled with the deleted reason", () => {
    expect(find(fileActions(memory({ outsideContent: true, deleted: true }), ctx()), "review")).toEqual({
      id: "review",
      ...off("This file was deleted."),
    });
  });

  it("viewerActionContext is the context of an act that reads only the item", () => {
    expect(viewerActionContext("files")).toEqual({
      host: "files",
      inViewer: true,
      dockShowsIt: true,
      windows: false,
      messageId: null,
      memoryOn: true,
      savedFull: false,
      hasPersonalAgent: true,
      openedFrom: null,
    });
    expect(viewerActionContext("dock").host).toBe("dock");
    expect(
      find(fileActions(memory({ outsideContent: true }), viewerActionContext("window")), "review"),
    ).toEqual({
      id: "review",
      ...enabled,
    });
  });
});

describe("fileActions › Saved", () => {
  it("Saved: Save to Files hidden", () => {
    const actions = fileActions(saved(), ctx());
    expect(find(actions, "save")).toBeUndefined();
    for (const a of actions) expect(a).toEqual({ id: a.id, ...enabled });
    expect(ids(actions)).toEqual([
      "open",
      "panel",
      "window",
      "download",
      "ask",
      "memory",
      "send",
      "rename",
      "move",
      "delete",
    ]);
  });
});

describe("fileActions › Save to memory (D-32)", () => {
  it("Save to memory only for .md/.txt ≤ 262,144 bytes, hidden on memory", () => {
    expect(find(fileActions(saved({ name: "notes.txt", size: 262_144 }), ctx()), "memory")).toEqual({
      id: "memory",
      ...enabled,
    });
    expect(find(fileActions(saved({ name: "NOTES.MD", size: 10 }), ctx()), "memory")).toEqual({
      id: "memory",
      ...enabled,
    });
    expect(find(fileActions(saved({ name: "notes.txt", size: 262_145 }), ctx()), "memory")).toEqual({
      id: "memory",
      ...off("Memory files can be up to 256 KB."),
    });
    expect(find(fileActions(saved({ name: "data.json" }), ctx()), "memory")).toEqual({
      id: "memory",
      ...off("Only text files can go to memory."),
    });
    expect(find(fileActions(sandbox({ name: "chart.html" }), ctx()), "memory")).toEqual({
      id: "memory",
      ...off("Only text files can go to memory."),
    });
    expect(find(fileActions(saved({ name: ".md" }), ctx()), "memory")).toEqual({
      id: "memory",
      ...off("Only text files can go to memory."),
    });
    expect(find(fileActions(memory(), ctx()), "memory")).toBeUndefined();
    expect(find(fileActions(saved(), ctx({ memoryOn: false })), "memory")).toBeUndefined();
  });
});

describe("fileActions › hosts", () => {
  it("the window host hides Open in window and Open in panel", () => {
    const win = ids(fileActions(saved(), ctx({ host: "window", inViewer: true })));
    expect(win).not.toContain("window");
    expect(win).not.toContain("panel");
    expect(win).not.toContain("open");
    const narrow = ids(fileActions(saved(), ctx({ windows: false })));
    expect(narrow).not.toContain("window");
    expect(narrow).toContain("panel");
    const docked = ids(fileActions(saved(), ctx({ host: "dock", dockShowsIt: true, inViewer: true })));
    expect(docked).not.toContain("panel");
    expect(docked).not.toContain("open");
    expect(docked).toContain("window");
    const viewer = ids(fileActions(saved(), ctx({ inViewer: true })));
    expect(viewer).not.toContain("open");
    expect(viewer).toContain("panel");
  });

  it("the /memory page (no agent) has no panel or window", () => {
    const page = ids(
      fileActions(
        memory({ locator: { root: "memory", agentId: null, ref: `${SCOPE}/notes/a.md` } }),
        ctx({ host: "memory" }),
      ),
    );
    expect(page).not.toContain("panel");
    expect(page).not.toContain("window");
    expect(page).toContain("open");
  });

  it("Download, Open, Open in panel and Open in window are never disabled", () => {
    const items = [
      attachment({ deleted: true }),
      sandbox({ canChange: false }),
      memory({ canChange: false }),
      saved({ agent: null }),
    ];
    for (const item of items) {
      for (const a of fileActions(item, ctx({ hasPersonalAgent: false, savedFull: true, memoryOn: false }))) {
        if (["open", "panel", "window", "download"].includes(a.id)) expect(a.enabled).toBe(true);
      }
    }
  });
});

describe("Ask about this and askTarget (D-19, D-41; § 9.1-9.2, R21)", () => {
  it("Ask disabled with its reason on a team bot", () => {
    const team = sandbox({ agent: { ...NOVA, personal: false } });
    expect(find(fileActions(team, ctx({ host: "sandbox-tab" })), "ask")).toEqual({
      id: "ask",
      ...off("Ask about files in your own agent's chats."),
    });
    expect(askTarget(team, ctx({ host: "sandbox-tab" }))).toBeNull();
    const none = attachment({ agent: null });
    expect(find(fileActions(none, ctx({ host: "chat" })), "ask")).toEqual({
      id: "ask",
      ...off("Ask about files in your own agent's chats."),
    });
    expect(askTarget(none, ctx())).toBeNull();
  });

  it("Ask disabled with {Agent} is turned off. for a disabled agent", () => {
    const offAgent = saved({ agent: { ...NOVA, enabled: false } });
    expect(find(fileActions(offAgent, ctx()), "ask")).toEqual({ id: "ask", ...off("Nova is turned off.") });
    expect(askTarget(offAgent, ctx())).toBeNull();
  });

  it("asks in the chat the file was opened from when the viewer can post there, else a new chat", () => {
    const from = { conversationId: CHAT, title: "Supplier contract", canPost: true };
    expect(askTarget(attachment(), ctx({ openedFrom: from }))).toEqual({
      kind: "chat",
      conversationId: CHAT,
      title: "Supplier contract",
    });
    expect(askTarget(attachment(), ctx({ openedFrom: { ...from, canPost: false } }))).toEqual({
      kind: "new",
      agentId: BOT,
    });
    expect(askTarget(saved(), ctx())).toEqual({ kind: "new", agentId: BOT });
    expect(find(fileActions(saved(), ctx()), "ask")).toEqual({ id: "ask", ...enabled });
  });

  it("a deleted file has no Ask target", () => {
    expect(askTarget(saved({ deleted: true }), ctx())).toBeNull();
  });
});

describe("fileActions › the skill host (07.27-33, UI-SPEC § 2.4)", () => {
  const SKILL = "01a11635-d6e7-7c87-9f17-0000000000e1";
  const skill = (
    version: number | "working",
    path: string,
    over: Partial<FileItem<SkillFileLocator>> = {},
  ): FileItem<SkillFileLocator> => ({
    ...base,
    agent: null,
    locator: { root: "skill", agentId: null, ref: skillFileRef(SKILL, version, path) },
    name: path.split("/").pop() ?? path,
    canChange: version === "working",
    readOnly: version !== "working",
    ...over,
  });
  const skillCtx = viewerActionContext("skill");

  it("the skill host offers download, copy path, rename and delete only", () => {
    const working = fileActions(skill("working", "references/tone.md"), skillCtx);
    expect(ids(working)).toEqual(["download", "copy-path", "rename", "delete"]);
    expect(working.every((a) => a.enabled)).toBe(true);

    expect(ids(fileActions(skill(3, "references/tone.md"), skillCtx))).toEqual(["download", "copy-path"]);
    // A reader of the working copy (no change rights) has no Rename or Delete either.
    expect(ids(fileActions(skill("working", "a.md", { canChange: false }), skillCtx))).toEqual([
      "download",
      "copy-path",
    ]);

    const root = fileActions(skill("working", "SKILL.md"), skillCtx);
    expect(find(root, "rename")).toMatchObject(off("Every skill needs a SKILL.md at its root."));
    expect(find(root, "delete")).toMatchObject(off("Every skill needs a SKILL.md at its root."));
    expect(FILE_REASONS.skillRoot).toBe("Every skill needs a SKILL.md at its root.");

    const gone = fileActions(skill("working", "references/tone.md", { deleted: true }), skillCtx);
    expect(find(gone, "rename")).toMatchObject(off("This file was deleted."));
    expect(find(gone, "delete")).toMatchObject(off("This file was deleted."));
    expect(find(gone, "download")).toMatchObject(enabled);
  });

  it("isSkillItem and isFilesItem split the skill root from the four Files roots", () => {
    expect(isSkillItem(skill(3, "a.md"))).toBe(true);
    expect(isFilesItem(skill(3, "a.md"))).toBe(false);
    for (const item of [attachment(), sandbox(), memory(), saved()]) {
      expect(isSkillItem(item)).toBe(false);
      expect(isFilesItem(item)).toBe(true);
    }
  });
});
