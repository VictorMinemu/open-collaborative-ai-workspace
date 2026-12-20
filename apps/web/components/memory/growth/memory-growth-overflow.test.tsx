import { memorySplitPreview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { useMemoryDraft } from "@/lib/memory-draft";
import { OrganizePreview, SplitPreview } from "./overflow";

it("keeps an open preview with its exact draft across layout changes and drops it on discard", () => {
  const open = (key: string) =>
    useMemoryDraft.getState().start({
      key,
      baseVersion: 1,
      original: "",
      scopeId: "scope",
      fileId: key,
      path: "MEMORY.md",
      content: "a".repeat(8300),
    });
  try {
    open("one");
    useMemoryDraft.getState().setPreview("one", true);
    expect(useMemoryDraft.getState().draft?.movePreview).toBe(true);
    useMemoryDraft.getState().setPreview("other", false);
    expect(useMemoryDraft.getState().draft?.movePreview).toBe(true);
    useMemoryDraft.getState().clear();
    open("two");
    expect(useMemoryDraft.getState().draft?.movePreview).toBeFalsy();
    useMemoryDraft.getState().setPreview("one", true);
    expect(useMemoryDraft.getState().draft?.movePreview).toBeFalsy();
  } finally {
    useMemoryDraft.getState().clear();
  }
});

it("shows the exact moved size, including a multibyte boundary, with no draft destination", () => {
  const text = `${"a".repeat(7935)}🚀${"b".repeat(310)}`;
  const preview = memorySplitPreview("MEMORY.md", text);
  expect(preview?.head.length).toBe(7935);
  expect(preview?.rest.startsWith("🚀")).toBe(true);
  expect(preview!.head + preview!.rest).toBe(text);
  const html = renderToStaticMarkup(<SplitPreview preview={preview!} />);
  expect(html.match(/tabindex="0"/gu)).toHaveLength(2);
  expect(html).toContain('aria-label="Main memory preview"');
  expect(html).toContain('aria-label="Topic preview"');
  expect(html).toContain("314 bytes");
  expect(html).toContain("🚀");
  expect(html).not.toContain("topics/main-");
  expect(memorySplitPreview("topics/MEMORY.md", text)).toBeNull();
  expect(memorySplitPreview("MEMORY.md", "a".repeat(8192))).toBeNull();
});
it("preserves paragraph endings and distinguishes an actual proposal from personal organization", () => {
  const text = `Keep this.\r\n\r\n${"x".repeat(8200)}`;
  const move = memorySplitPreview("Memory.md", text)!;
  expect(move.head).toBe("Keep this.\r\n\r\n");
  const render = (shared: boolean) =>
    renderToStaticMarkup(
      <OrganizePreview
        plan={{
          kind: "preview",
          expectedVersion: 2,
          digest: "a".repeat(64),
          shared,
          head: move.head,
          spill: { content: move.rest, path: "topics/main-cae4fb7b-25fe-4539-8076-0f690cb5e103.md" },
        }}
        busy={false}
        confirm={() => {}}
      />,
    );
  expect(render(true)).toContain("Request approval");
  expect(render(true)).toContain("topics/main-cae4fb7b-25fe-4539-8076-0f690cb5e103.md");
  expect(render(false)).toContain(">Organize<");
  expect(render(false)).not.toContain("Request approval");
});
