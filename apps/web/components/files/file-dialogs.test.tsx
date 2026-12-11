import type { ReactNode } from "react";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { DeleteFileDialog, deleteWords } from "./delete-file-dialog";
import { InlineError, rejectionText } from "./dialog-shared";
import { FolderPicker, folderTree } from "./folder-picker";
import { MoveFileDialog, moveReducer, moveSubmission } from "./move-file-dialog";
import { fileNameError, RenameFileDialog, stemRange } from "./rename-file-dialog";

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
