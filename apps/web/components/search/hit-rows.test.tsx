import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CardHitRow, FileHitRow, MemoryHitRow } from "./hit-rows";

const createdAt = new Date().toISOString();
const card = {
  id: "card",
  boardId: "sales",
  boardName: "Sales",
  column: "Done",
  rootId: "root",
  title: "Quarter \uE000one\uE001",
  snippet: "<script>text</script>",
  createdAt,
};

it("a card links to its thread with its full title and meta line as its accessible name", () => {
  const html = renderToStaticMarkup(<CardHitRow hit={card} size="page" />);
  expect(html).toContain('aria-label="Quarter one · #Sales · Done · just now"');
  expect(html).toContain('href="/chat/sales?thread=root&amp;m=root"');
  expect(html).toContain('data-testid="search-page-hit"');
  expect(html).toContain('data-kind="card"');
  expect(html).toContain("<mark");
  expect(html).toContain("&lt;script&gt;");
});

const file = {
  id: "file",
  source: "saved" as const,
  ref: { root: "saved" as const, savedFileId: "saved" },
  agentId: "agent",
  name: "October buy orders for all vendors.pdf",
  type: "PDF",
  createdAt,
};
const memory = {
  scopeId: "scope",
  scopeLabel: "Sales",
  path: "buyers/contracts.md",
  snippet: "A \uE000vendor\uE001",
  updatedAt: createdAt,
};

it("each row's accessible name is its title and meta line", () => {
  const html = renderToStaticMarkup(
    <>
      <FileHitRow hit={file} size="page" />
      <MemoryHitRow hit={memory} size="page" />
    </>,
  );
  expect(html).toContain(`aria-label="${file.name} · Saved files · PDF · just now"`);
  expect(html).toContain('aria-label="contracts.md · Sales · buyers/ · updated just now"');
  expect(html).toContain('href="/memory/scope/buyers/contracts.md"');
  expect(html).toContain('title="buyers/contracts.md"');
  expect(html).toContain('href="/agent/agent/files/saved/saved"');
  expect(html).toContain('data-kind="file"');
  expect(html).toContain('data-kind="memory"');
});

it("titles truncate to one line and snippets clamp to two", () => {
  const html = renderToStaticMarkup(<FileHitRow hit={{ ...file, snippet: "a body" }} size="page" />);
  expect(html).toContain("truncate");
  expect(html).toContain("line-clamp-2");
  expect(html).toMatch(/October buy orders[^<]*…[^<]*\.pdf</);
  expect(renderToStaticMarkup(<FileHitRow hit={file} size="page" />)).not.toContain("line-clamp-2");
});

it("keeps the palette option target, full text and Best matches kind in the accessible name", () => {
  const html = renderToStaticMarkup(
    <MemoryHitRow size="palette" hit={memory} best option={{ id: "row-2", "aria-selected": true }} />,
  );
  expect(html).toContain('data-testid="search-result"');
  expect(html).toContain('role="option"');
  expect(html).toContain('aria-selected="true"');
  expect(html).toContain(
    'aria-label="contracts.md · Memory · Sales · buyers/ · updated just now · A vendor"',
  );
  expect(html).not.toContain("<a ");
});
