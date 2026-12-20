import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { memoryKeys } from "@/lib/memory-queries";
import { FolderIndexLink, generatedFolder, IndexEntries, MemoryIndexView, RelatedFiles } from "./index-view";

const scopeId = "sales";
const id = "d10b6972-30a2-46ff-8388-5e3d1df31161";
const render = (more: boolean) =>
  renderToStaticMarkup(
    <IndexEntries
      scopeId={scopeId}
      folder="people/"
      entries={[
        { kind: "folder", path: "Past work/INDEX.md", label: "Past work" },
        { kind: "file", path: "INDEX.md", label: "INDEX.md" },
        { kind: "person", path: `${id}.md`, label: "Robin Hall", personId: id },
      ]}
      more={more}
      busy={false}
      onMore={() => {}}
    />,
  );
it("links only supplied, scope-relative entries and separates a real file from generated pages", () => {
  const html = render(true);
  expect(html).toContain("/memory/sales/people/Past%20work/INDEX.md?index=1");
  expect(html).toContain('href="/memory/sales/people/INDEX.md"');
  expect(html).toContain(`href="/memory/sales/people/${id}.md"`);
  expect(html).toContain("Robin Hall");
  expect(html).toContain("Load more");
  expect(html).not.toMatch(/Rename|Save|Edit|Copy|hidden team/i);
  expect(render(false)).not.toContain("Load more");
  expect(generatedFolder("topics/INDEX.md", "1")).toBe("topics/");
  expect(generatedFolder("INDEX.md", "1")).toBe("");
  expect(generatedFolder("topics/INDEX.md", null)).toBeNull();
  expect(generatedFolder("notes.md", "1")).toBeNull();
  expect(renderToStaticMarkup(<FolderIndexLink scopeId={scopeId} path="people/INDEX.md" />)).toContain(
    "Open folder index",
  );
});
it("keeps every permitted server link separate and never hints at missing rows", () => {
  expect(renderToStaticMarkup(<RelatedFiles scopeId={scopeId} references={[]} />)).toBe("");
  const html = renderToStaticMarkup(
    <RelatedFiles
      scopeId={scopeId}
      references={[
        { kind: "continuation", label: "Open topic", path: "topics/first.md" },
        { kind: "index", label: "People", path: "people/INDEX.md" },
        { kind: "file", label: "Weekly log", path: "weekly-log.md" },
      ]}
    />,
  );
  expect(html).toContain("Related files");
  expect(html).toContain("Open topic");
  expect(html).toContain("/memory/sales/people/INDEX.md?index=1");
  expect(html).toContain("/memory/sales/weekly-log.md");
  expect(html).not.toContain("Robin Hall");
  expect(memoryKeys.index("org", "owner", scopeId, "people/")).not.toEqual(
    memoryKeys.index("org", "other", scopeId, "people/"),
  );
  expect(memoryKeys.index("org", "owner", scopeId, "people/")).not.toEqual(
    memoryKeys.index("org", "owner", "other", "people/"),
  );
  expect(memoryKeys.index("org", "owner", scopeId, "people/")).not.toEqual(
    memoryKeys.index("other", "owner", scopeId, "people/"),
  );
});
it("gives the programmatically focused heading a visible keyboard indicator", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryIndexView scopeId={scopeId} folder="people/" />
    </QueryClientProvider>,
  );
  const heading = html.match(/<h1[^>]*>Folder index<\/h1>/u)?.[0];
  expect(heading).toContain('tabindex="-1"');
  expect(heading).toContain("focus-visible:ring-[3px]");
});

it("keeps an authorized empty root free of actions", () => {
  const html = renderToStaticMarkup(
    <IndexEntries scopeId={scopeId} folder="" entries={[]} more={false} busy={false} onMore={() => {}} />,
  );
  expect(html).toContain("No files in this folder");
  expect(html).not.toMatch(/button|href|title=/u);
});
