import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectRowModel } from "./model";
import type { SortableList } from "./order";
import { ProjectRow } from "./rows";
import { listNoun, SidebarOrderProvider, SortableRow } from "./sortable";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

/**
 * ADR-0170: what a row says before anyone touches it. The moves themselves (pointer, finger, keyboard, menu) are in
 * `e2e/tests/work-zone-sidebar-order.spec.ts`: they need a real browser.
 */

const DEPARTMENT = "01a11635-d6e7-7c87-9f17-0000000000e1";
const [A, B] = ["01a11635-d6e7-7c87-9f17-0000000000a1", "01a11635-d6e7-7c87-9f17-0000000000a2"] as const;
const KEY = `wz:unit:${DEPARTMENT}`;
const project: ProjectRowModel = {
  id: A,
  name: "Billing",
  pill: null,
  live: 0,
  sessions: [],
  more: 0,
  active: false,
  repoCount: 1,
  fold: null,
};

const row = (
  <SortableRow list={KEY} id={A} name="Billing">
    <ProjectRow project={project} list={KEY} onToggle={() => {}} onNewSession={() => {}} />
  </SortableRow>
);
const inOrder = (list: Partial<SortableList> | null) =>
  renderToStaticMarkup(
    <SidebarOrderProvider
      navRef={{ current: null }}
      lists={new Map(list ? [[KEY, { key: KEY, shown: [A, B], rest: [], manual: false, ...list }]] : [])}
      saved={() => undefined}
      save={() => {}}
      onDragging={() => {}}
    >
      {row}
    </SidebarOrderProvider>,
  );

describe("a row that can be moved", () => {
  it("stays a link that opens its project, with its own arrange button outside the arrow-key order", () => {
    const html = inOrder({});
    expect(html).toContain(`href="/work-zone/projects/${A}"`);
    expect(html).toContain(`data-sort-list="${KEY}"`);
    expect(html).toMatch(/<button[^>]*aria-label="Arrange Billing"/);
    expect(html).toMatch(/<button[^>]*data-row-actions=""[^>]*/);
    // dnd-kit must not turn the row into a button that Enter picks up.
    expect(html).not.toContain("aria-roledescription");
    expect(html).toMatch(/role="status"/);
  });

  it("alone in its list there is nothing to arrange, unless the person ordered it", () => {
    expect(inOrder({ shown: [A] })).not.toContain("Arrange Billing");
    expect(inOrder({ shown: [A], manual: true })).toContain("Arrange Billing");
  });

  it("in a closed list or in search results it is the plain row", () => {
    expect(inOrder(null)).not.toContain("Arrange");
    const plain = renderToStaticMarkup(row);
    expect(plain).not.toContain("Arrange");
    expect(plain).not.toContain("data-sort-list");
  });
});

it("names what a list holds", () => {
  expect(
    ["wz:sections", "wz:personal", KEY, `wz:project:${A}`, `wz:repo:${A}`, `wz:session:${A}`].map(listNoun),
  ).toEqual(["section", "repository", "project", "session", "session", "child session"]);
});
