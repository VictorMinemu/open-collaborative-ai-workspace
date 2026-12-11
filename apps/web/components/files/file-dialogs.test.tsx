import type { AgentChatSummary, ChannelSummary, DmSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { chatKeys } from "@/lib/chat-queries";
import { DeleteFileDialog, deleteWords } from "./delete-file-dialog";
import { InlineError, rejectionText } from "./dialog-shared";
import { FolderPicker, folderTree } from "./folder-picker";
import { MoveFileDialog, moveReducer, moveSubmission } from "./move-file-dialog";
import { fileNameError, RenameFileDialog, stemRange } from "./rename-file-dialog";
import {
  memoryDialogError,
  memoryFileName,
  memoryTargetError,
  SaveToMemoryDialog,
} from "./save-to-memory-dialog";
import { type SendTarget, SendToChatDialog, SendToChatView, sendTargets } from "./send-to-chat-dialog";

/**
 * The file dialogs (07.25-12, D-22, D-38, UI-SPEC § 11.5, § 11.6, § 11.9). Rendered to static markup in node (the web
 * project's component tests): the dialog renders in place, and its content and buttons are recorded with their props
 * (the `snooze.test.tsx` pattern), so a test runs what pressing a button runs and checks where focus goes. Live typing,
 * real focus and the tree's keys are the e2e's (`file-actions.spec`).
 */

type Recorded = Record<string, unknown> & { onClick?: () => unknown; disabled?: boolean };

const h = vi.hoisted(() => ({
  contents: new Map<string, Record<string, unknown>>(),
  buttons: new Map<string, Record<string, unknown> & { onClick?: () => unknown; disabled?: boolean }>(),
}));

/** The visible words of a node (a button's label without its icon). */
function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textOf((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: { open?: boolean; children: ReactNode }) =>
      props.open ? createElement("div", { "data-dialog": "open" }, props.children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.contents.set(String(p["data-testid"]), p);
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const key = (props as Record<string, unknown>)["data-testid"] ?? textOf(props.children).trim();
      h.buttons.set(String(key), props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const render = (node: ReactNode) => renderToStaticMarkup(node);
const button = (label: string): Recorded => {
  const b = h.buttons.get(label);
  if (!b) throw new Error(`no button "${label}" (have: ${[...h.buttons.keys()].join(", ")})`);
  return b;
};

beforeEach(() => {
  h.contents.clear();
  h.buttons.clear();
});

describe("Rename (UI-SPEC § 11.5)", () => {
  it("Rename shows the live already-here error", () => {
    expect(fileNameError("q3-plan.md", ["q3-plan.md", "b.md"])).toBe(
      "A file with this name is already here.",
    );
    expect(fileNameError("", [])).toBe("Enter a name.");
    expect(fileNameError("   ", [])).toBe("Enter a name.");
    expect(fileNameError("a/b", [])).toBe("Names can't contain / or \\.");
    expect(fileNameError("a\\b", [])).toBe("Names can't contain / or \\.");
    expect(fileNameError("x".repeat(256), [])).toBe("Names can be up to 255 characters.");
    expect(fileNameError("x".repeat(255), [])).toBeNull();
    expect(fileNameError("q3-final.md", ["q3-plan.md", "b.md"])).toBeNull();

    expect(stemRange("q3-plan.md")).toEqual([0, 7]);
    expect(stemRange(".env")).toEqual([0, 4]);
    expect(stemRange("Makefile")).toEqual([0, 8]);
    expect(stemRange("archive.tar.gz")).toEqual([0, 11]);

    const out = render(
      <RenameFileDialog
        open
        name="q3-plan.md"
        validate={(n) => fileNameError(n, ["b.md"])}
        onSubmit={async () => {}}
        onOpenChange={() => {}}
      />,
    );
    expect(out).toContain('data-testid="file-rename-dialog"');
    expect(out).toContain("Rename “q3-plan.md”");
    expect(out).toContain(">Name<");
    expect(out).toMatch(/<input[^>]*value="q3-plan.md"/);
    // No error before the person has typed or left the field.
    expect(out).not.toContain('role="alert"');
    expect(button("Cancel")).toBeTruthy();
    // The unchanged name is not a rename.
    expect(button("Rename").disabled).toBe(true);
    expect(out.indexOf(">Cancel<")).toBeLessThan(out.indexOf(">Rename<"));
  });

  it("Cancel closes without submitting; memory proposals read Propose; closed renders nothing", () => {
    const onSubmit = vi.fn(async () => {});
    const onOpenChange = vi.fn();
    render(
      <RenameFileDialog
        open
        name="a.md"
        validate={() => null}
        onSubmit={onSubmit}
        onOpenChange={onOpenChange}
        submitLabel="Propose"
      />,
    );
    button("Cancel").onClick?.();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(h.buttons.has("Propose")).toBe(true);
    expect(
      render(
        <RenameFileDialog
          open={false}
          name="a.md"
          validate={() => null}
          onSubmit={onSubmit}
          onOpenChange={onOpenChange}
        />,
      ),
    ).toBe("");
  });
});

describe("Move with the folder picker (UI-SPEC § 11.6, D-38)", () => {
  it("Move creates a folder and submits its path", () => {
    const start = { selected: "reports/", extra: [] as string[] };
    const added = moveReducer(start, { type: "add", parent: "reports/", name: "2026" });
    expect(added.selected).toBe("reports/2026/");
    expect(added.extra).toEqual(["reports/2026/"]);
    expect(added.nameError ?? null).toBeNull();

    const bad = moveReducer(start, { type: "add", parent: "reports/", name: "a/b" });
    expect(bad.selected).toBe("reports/");
    expect(bad.extra).toEqual([]);
    expect(bad.nameError).toBe("Names can't contain / or \\.");
    expect(moveReducer(start, { type: "add", parent: "reports/", name: "" }).nameError).toBe("Enter a name.");
    // A folder that is already there is selected, never listed twice.
    const again = moveReducer(added, { type: "add", parent: "reports/", name: "2026" });
    expect(again.extra).toEqual(["reports/2026/"]);
    expect(again.selected).toBe("reports/2026/");

    // Move here is off on the current folder, on for the new one.
    expect(moveSubmission(start, "reports/")).toBeNull();
    expect(moveSubmission(added, "reports/")).toBe("reports/2026/");
    expect(moveSubmission(moveReducer(added, { type: "select", folder: "" }), "reports/")).toBe("");

    const onSubmit = vi.fn(async () => {});
    const out = render(
      <MoveFileDialog
        open
        name="q3-plan.md"
        rootLabel="Saved"
        folders={["reports/", "archive/"]}
        current="reports/"
        onSubmit={onSubmit}
        onOpenChange={() => {}}
      />,
    );
    expect(out).toContain('data-testid="file-move-dialog"');
    expect(out).toContain("Move “q3-plan.md”");
    expect(out).toContain("Pick a folder in Saved.");
    expect(out).toContain('data-testid="folder-picker"');
    expect(out).toContain('role="tree"');
    expect(out).toContain("New folder");
    expect(button("Move here").disabled).toBe(true);
    button("Move here").onClick?.();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("folderTree nests folders under the root row; the picker marks the current folder", () => {
    const tree = folderTree("Saved", ["contracts/", "contracts/2026/"]);
    expect(tree.name).toBe("Saved");
    expect(tree.path).toBe("");
    expect(tree.children.map((c) => c.path)).toEqual(["contracts/"]);
    expect(tree.children[0]?.name).toBe("contracts");
    expect(tree.children[0]?.children.map((c) => [c.path, c.name])).toEqual([["contracts/2026/", "2026"]]);
    // A deep folder brings its parents; siblings sort by name, numbers in order.
    const deep = folderTree("Personal", ["b/x/y/", "a/", "b/10/", "b/9/"]);
    expect(deep.children.map((c) => c.path)).toEqual(["a/", "b/"]);
    expect(deep.children[1]?.children.map((c) => c.name)).toEqual(["9", "10", "x"]);
    expect(deep.children[1]?.children[2]?.children.map((c) => c.path)).toEqual(["b/x/y/"]);

    const out = render(
      <FolderPicker
        rootLabel="Saved"
        folders={["contracts/", "contracts/2026/", "archive/"]}
        selected="archive/"
        current="contracts/"
        onSelect={() => {}}
      />,
    );
    expect(out).toContain('data-testid="folder-picker"');
    expect(out).toContain('aria-label="Folders in Saved"');
    expect(out).toContain(">Saved<");
    const contracts = out.indexOf(">contracts<");
    expect(contracts).toBeGreaterThan(0);
    expect(out.indexOf("(current)")).toBeGreaterThan(contracts);
    expect(out).toMatch(/aria-label="contracts, current folder"/);
    expect(out).toMatch(
      /data-folder="archive\/"[^>]*data-selected="true"|data-selected="true"[^>]*data-folder="archive\/"/,
    );
  });
});

describe("Delete always confirms (UI-SPEC § 11.9)", () => {
  it("the words per root: memory and sandbox keep theirs, Saved has its own", () => {
    expect(deleteWords({ root: "saved", name: "contract.pdf" })).toEqual({
      title: "Delete “contract.pdf”?",
      body: "It's removed from your saved files. The message it came from keeps its copy. This can't be undone.",
      confirm: "Delete",
    });
    expect(deleteWords({ root: "memory", name: "a.md", path: "notes/a.md", scopeLabel: "Ventas" })).toEqual({
      title: "Delete notes/a.md?",
      body: "Everyone with access to Ventas memory loses this file, bots included.",
      confirm: "Delete file",
    });
    expect(deleteWords({ root: "sandbox", name: "q3.csv", agentName: "Nova" })).toEqual({
      title: "Delete q3.csv?",
      body: "It's removed from Nova's sandbox. This can't be undone.",
      confirm: "Delete",
    });
  });

  it("Delete needs the confirm button and returns focus", () => {
    const opener = createRef<HTMLButtonElement>();
    const onConfirm = vi.fn(async () => {});
    const onOpenChange = vi.fn();
    const out = render(
      <DeleteFileDialog
        open
        root="saved"
        name="contract.pdf"
        onConfirm={onConfirm}
        onOpenChange={onOpenChange}
        returnFocus={opener}
      />,
    );
    expect(out).toContain('data-testid="file-delete-dialog"');
    expect(out).toContain("Delete “contract.pdf”?");
    expect(out).toContain("The message it came from keeps its copy.");
    const content = h.contents.get("file-delete-dialog");
    const cancel = button("Cancel");
    expect(content?.initialFocus).toBeTruthy();
    expect(content?.initialFocus).toBe(cancel.ref);
    expect(content?.finalFocus).toBe(opener);
    const confirm = button("file-delete-confirm");
    expect(confirm.variant).toBe("destructive");
    expect(textOf(confirm.children)).toBe("Delete");
    expect(out.indexOf(">Cancel<")).toBeLessThan(out.indexOf(">Delete<"));

    cancel.onClick?.();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
    confirm.onClick?.();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("memory and sandbox render their existing words", () => {
    const memory = render(
      <DeleteFileDialog
        open
        root="memory"
        name="a.md"
        path="notes/a.md"
        scopeLabel="Ventas"
        onConfirm={async () => {}}
        onOpenChange={() => {}}
      />,
    );
    expect(memory).toContain("Delete notes/a.md?");
    expect(memory).toContain("Everyone with access to Ventas memory loses this file, bots included.");
    expect(textOf(button("file-delete-confirm").children)).toBe("Delete file");
    const sandbox = render(
      <DeleteFileDialog
        open
        root="sandbox"
        name="q3.csv"
        agentName="Nova"
        onConfirm={async () => {}}
        onOpenChange={() => {}}
      />,
    );
    expect(sandbox).toContain("Delete q3.csv?");
    expect(sandbox).toContain("It&#x27;s removed from Nova&#x27;s sandbox. This can&#x27;t be undone.");
  });

  it("a rejected confirm shows its sentence in an alert; API codes never show", () => {
    expect(
      rejectionText(
        new Error("A file with this name is already in reports."),
        "Couldn't move it. Try again.",
      ),
    ).toBe("A file with this name is already in reports.");
    expect(
      rejectionText(new ApiRequestError(500, "boom", "internal_error"), "Couldn't delete it. Try again."),
    ).toBe("Couldn't delete it. Try again.");
    expect(
      rejectionText(new ApiRequestError(0, "network_error", "x"), "Couldn't delete it. Try again."),
    ).toBe("You're offline. Try again when you're back online.");
    expect(rejectionText("nope", "Couldn't rename it. Try again.")).toBe("Couldn't rename it. Try again.");
    const out = render(<InlineError message="Couldn't delete it. Try again." />);
    expect(out).toContain('role="alert"');
    expect(out).toContain("Couldn&#x27;t delete it. Try again.");
    expect(render(<InlineError message={null} />)).toBe("");
  });
});

describe("Save to memory (D-32, UI-SPEC § 11.7)", () => {
  it("proposes {base}.md", () => {
    expect(memoryFileName("notes.txt")).toBe("notes.md");
    expect(memoryFileName("plan.md")).toBe("plan.md");
    expect(memoryFileName("Q3 plan.final.txt")).toBe("Q3 plan.final.md");
    expect(memoryFileName("README")).toBe("README.md");
    expect(memoryFileName("Plan.MD")).toBe("Plan.md");
  });

  it("checks the target path with memory's grammar and words", () => {
    expect(memoryTargetError("notes/", "a b.md")).toBeNull();
    expect(memoryTargetError("", "plan.md")).toBeNull();
    expect(memoryTargetError("notes/", " a.md")).toBe("Remove spaces at the start or end of a name.");
    expect(memoryTargetError("notes/", "a.txt")).toBe("File names end in .md (lowercase).");
    expect(memoryTargetError("notes/", "")).toBe("Enter a name.");
  });

  it("shows memory's refusals as memory says them", () => {
    const secret = new ApiRequestError(422, "secret_detected", "Secret detected", {
      findings: [
        { kind: "secret", severity: "block", source: "builtin", count: 1, samples: ["sk-…9f"], lines: [4] },
      ],
    });
    expect(memoryDialogError(secret)).toEqual({
      kind: "secret",
      headline: "This looks like a secret on line 4.",
      detail: "Secrets can't be stored in memory. Remove it first.",
    });
    expect(memoryDialogError(new ApiRequestError(409, "memory_path_exists", "x"))).toEqual({
      kind: "text",
      message: "A file with this name already exists.",
    });
    expect(memoryDialogError(new ApiRequestError(422, "memory_scope_full", "x"))).toEqual({
      kind: "text",
      message: "This memory holds 2,000 files, the most it can. Delete or merge files first.",
    });
    expect(memoryDialogError(new ApiRequestError(0, "network_error", "x"))).toEqual({
      kind: "text",
      message: "You're offline. Try again when you're back online.",
    });
    expect(memoryDialogError(new ApiRequestError(500, "internal", "x"))).toEqual({
      kind: "text",
      message: "Couldn't save it to memory. Try again.",
    });
  });

  it("renders its intro, the Personal picker and the prefilled Markdown name", () => {
    const out = render(
      <SaveToMemoryDialog
        open
        name="notes.txt"
        folders={["clients/"]}
        onSubmit={async () => {}}
        onOpenChange={() => {}}
      />,
    );
    expect(out).toContain('data-testid="file-memory-dialog"');
    expect(out).toContain("Save to memory");
    expect(out).toContain("Saved in your personal memory. Only you can see this. Admins can&#x27;t.");
    expect(out).toContain('data-testid="folder-picker"');
    expect(out).toContain('aria-label="Folders in Personal"');
    expect(out.indexOf(">Personal<")).toBeLessThan(out.indexOf(">clients<"));
    expect(out).toMatch(/<input[^>]*value="notes.md"/);
    expect(out).toContain("Memory files are Markdown. The text is saved as is.");
    expect(button("Save to memory").disabled).toBeFalsy();
    expect(out).not.toContain('role="alert"');
    // The field takes the first focus.
    expect(h.contents.get("file-memory-dialog")?.initialFocus).toBeTruthy();
  });
});

const ORG = "00000000-0000-4000-8000-0000000000aa";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function channel(n: number, over: Partial<ChannelSummary> = {}): ChannelSummary {
  return {
    id: uuid(n),
    organizationId: ORG,
    kind: "channel",
    name: `chan-${n}`,
    slug: `chan-${n}`,
    topic: null,
    visibility: "public",
    parentConversationId: null,
    rootMessageId: null,
    createdBy: null,
    archivedAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    isMember: true,
    memberCount: 3,
    latestMessageSeq: 1,
    lastReadSeq: 1,
    lastMessageAt: "2026-12-01T09:00:00.000Z",
    isDefault: false,
    ...over,
  } as ChannelSummary;
}

function dm(n: number, over: Partial<DmSummary> = {}): DmSummary {
  return {
    id: uuid(n),
    organizationId: ORG,
    kind: "dm",
    name: null,
    slug: null,
    topic: null,
    visibility: "private",
    parentConversationId: null,
    rootMessageId: null,
    createdBy: null,
    archivedAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    counterpart: {
      kind: "user",
      id: uuid(900 + n),
      name: `Person ${n}`,
      handle: `p${n}`,
      avatarUrl: null,
      deactivated: false,
    },
    latestMessageSeq: 1,
    lastReadSeq: 1,
    lastMessageAt: "2026-12-01T09:00:00.000Z",
    ...over,
  } as DmSummary;
}

function agentChat(n: number, over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: uuid(n),
    agentId: uuid(500),
    title: `Chat ${n}`,
    titleSource: "user",
    emoji: "chat",
    pinnedAt: null,
    archived: false,
    lastActivityAt: "2026-12-01T09:00:00.000Z",
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  } as AgentChatSummary;
}

describe("Send to a chat (UI-SPEC § 11.8, R18)", () => {
  const lists = () => ({
    channels: [
      channel(1, { name: "ventas", lastMessageAt: "2026-12-05T10:00:00.000Z" }),
      channel(2, { name: "not-mine", isMember: false, lastMessageAt: "2026-12-09T10:00:00.000Z" }),
      channel(3, { name: "old", archivedAt: "2026-12-02T10:00:00.000Z" }),
      channel(4, {
        name: "announcements",
        viewerCan: ["channel.read"],
        lastMessageAt: "2026-12-08T10:00:00.000Z",
      }),
      channel(5, {
        name: "support",
        viewerCan: ["channel.read", "channel.post"],
        lastMessageAt: "2026-12-07T10:00:00.000Z",
      }),
    ],
    dms: [
      dm(10, {
        lastMessageAt: "2026-12-06T10:00:00.000Z",
        counterpart: {
          kind: "user",
          id: uuid(910),
          name: "Íñigo Supervía",
          handle: "inigo",
          avatarUrl: null,
          deactivated: false,
        },
      }),
      dm(11, {
        kind: "group",
        lastMessageAt: null,
        createdAt: "2026-11-01T09:00:00.000Z",
        counterpart: {
          kind: "group",
          name: "Ana, Bo",
          members: [
            { kind: "user", id: uuid(920), name: "Ana", avatarUrl: null },
            { kind: "user", id: uuid(921), name: "Bo", avatarUrl: null },
          ],
        },
      }),
    ],
    agentChats: [
      {
        agentName: "Nova",
        chats: [
          agentChat(20, { title: "Q3 plan", lastActivityAt: "2026-12-10T10:00:00.000Z" }),
          agentChat(21, { title: "Archived", archived: true, lastActivityAt: "2026-12-11T10:00:00.000Z" }),
          // The agent's first chat is its DM: listed once, as the agent chat.
          agentChat(12, { title: "Nova", isFirstChat: true, lastActivityAt: "2026-12-04T10:00:00.000Z" }),
        ],
      },
    ],
  });

  it("lists only postable conversations, newest first", () => {
    const withBotDm = lists();
    withBotDm.dms.push(
      dm(12, {
        lastMessageAt: "2026-12-04T10:00:00.000Z",
        counterpart: {
          kind: "agent",
          id: uuid(500),
          name: "Nova",
          username: "nova",
          avatarUrl: null,
          status: "ready",
          scope: "personal",
        },
      } as Partial<DmSummary>),
    );
    const out = sendTargets(withBotDm, "");
    expect(out.map((t) => [t.kind, t.title])).toEqual([
      ["agent_chat", "Q3 plan"],
      ["channel", "support"],
      ["dm", "Íñigo Supervía"],
      ["channel", "ventas"],
      ["agent_chat", "Nova"],
      ["group", "Ana, Bo"],
    ]);
    const q3 = out[0] as SendTarget;
    expect(q3).toMatchObject({ conversationId: uuid(20), agentId: uuid(500), agentName: "Nova" });
  });

  it("filters as they type, case and accents folded", () => {
    expect(sendTargets(lists(), "sup").map((t) => t.title)).toEqual(["support", "Íñigo Supervía"]);
    expect(sendTargets(lists(), "INIGO").map((t) => t.title)).toEqual(["Íñigo Supervía"]);
    expect(sendTargets(lists(), "nova").map((t) => t.title)).toEqual(["Q3 plan", "Nova"]);
    expect(sendTargets(lists(), "zzz")).toEqual([]);
  });

  it("its states: loading, empty, error, too large; a labelled listbox of options", () => {
    const base = {
      query: "",
      onQueryChange: () => {},
      onRetry: () => {},
      onPick: () => {},
      pendingId: null,
      error: null,
      tooLarge: null,
    };
    const loading = render(<SendToChatView {...base} status="loading" targets={[]} />);
    expect(loading.match(/data-testid="send-target-skeleton"/g)?.length).toBe(5);
    expect(loading).toContain('aria-busy="true"');

    const empty = render(<SendToChatView {...base} query="sup" status="ready" targets={[]} />);
    expect(empty).toContain("No chats match “sup”.");

    const failed = render(<SendToChatView {...base} status="error" targets={[]} />);
    expect(failed).toContain("Couldn&#x27;t load your chats.");
    expect(failed).toContain("Try again");

    const big = render(
      <SendToChatView
        {...base}
        status="ready"
        targets={sendTargets(lists(), "")}
        tooLarge="This file is larger than 25 MB, the most a message can carry."
      />,
    );
    expect(big).toContain("This file is larger than 25 MB, the most a message can carry.");
    expect(big).not.toContain('role="option"');

    const ready = render(<SendToChatView {...base} status="ready" targets={sendTargets(lists(), "")} />);
    expect(ready).toContain('role="combobox"');
    expect(ready).toContain('aria-label="Search chats and people"');
    expect(ready).toMatch(/role="listbox"[^>]*aria-label="Chats"|aria-label="Chats"[^>]*role="listbox"/);
    expect(ready.match(/role="option"/g)?.length).toBe(6);
    expect(ready).toContain("# support");
    expect(ready).toContain(">Nova<");
    expect(ready).toMatch(/aria-activedescendant="[^"]+"/);

    const rejected = render(
      <SendToChatView {...base} status="ready" targets={[]} error="Couldn't add the file. Try again." />,
    );
    expect(rejected).toContain('role="alert"');
  });

  it("the dialog: loading while the lists load; with them, the rows, titled and introduced", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (node: ReactNode) => render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
    const loading = wrap(<SendToChatDialog open size={10} onPick={async () => {}} onOpenChange={() => {}} />);
    expect(loading).toContain('data-testid="file-send-dialog"');
    expect(loading).toContain("Send to a chat");
    expect(loading).toContain("It&#x27;s added to a message you can still edit before sending.");
    expect(loading).toContain('data-testid="send-target-skeleton"');

    const l = lists();
    qc.setQueryData(chatKeys.channels, { channels: l.channels });
    qc.setQueryData(chatKeys.dms, { dms: l.dms });
    qc.setQueryData(["agents", "personal"], { bots: [], max: 1, canCreate: true });
    qc.setQueryData(["attachments", "config"], {
      enabled: true,
      maxBytes: 1024,
      maxPerMessage: 10,
      reason: null,
    });
    const ready = wrap(<SendToChatDialog open size={10} onPick={async () => {}} onOpenChange={() => {}} />);
    expect(ready).toContain("# support");
    expect(ready).not.toContain("send-target-skeleton");
    const big = wrap(<SendToChatDialog open size={4096} onPick={async () => {}} onOpenChange={() => {}} />);
    expect(big).toContain("This file is larger than 1 KB, the most a message can carry.");
  });
});
