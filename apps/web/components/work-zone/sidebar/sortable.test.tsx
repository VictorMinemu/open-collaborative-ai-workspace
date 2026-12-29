import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectRowModel, RepoRowModel } from "./model";
import type { SortableList } from "./order";
import { ProjectRow, RepoRow } from "./rows";
import { listNoun, SidebarOrderProvider, SortableRow } from "./sortable";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

/**
 * ADR-0177: what a row says before anyone touches it. The moves themselves (pointer, finger, keyboard, menu) are in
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
      nav={null}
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

it("a personal repository has one menu for sharing it and for its place in the order (ADR-0127, ADR-0177)", () => {
  const repo: RepoRowModel = {
    projectId: A,
    name: "scratch",
    hiddenProject: false,
    sharing: null,
    share: { kind: "own" },
    live: 0,
    sessions: [],
    more: 0,
    expanded: false,
    fold: null,
  };
  const menus = (shown: string[], onShare?: () => void) =>
    renderToStaticMarkup(
      <SidebarOrderProvider
        nav={null}
        lists={new Map([["wz:personal", { key: "wz:personal", shown, rest: [], manual: false }]])}
        saved={() => undefined}
        save={() => {}}
        onDragging={() => {}}
      >
        <RepoRow repo={repo} list="wz:personal" onShare={onShare} />
      </SidebarOrderProvider>,
    ).match(/aria-haspopup="menu"/g)?.length ?? 0;
  expect(menus([A, B], () => {})).toBe(1);
  expect(menus([A, B])).toBe(1);
  expect(menus([A], () => {})).toBe(1);
  expect(menus([A])).toBe(0);
});

it("names what a list holds", () => {
  expect(
    ["wz:sections", "wz:personal", KEY, `wz:project:${A}`, `wz:repo:${A}`, `wz:session:${A}`].map(listNoun),
  ).toEqual(["section", "repository", "project", "session", "session", "child session"]);
});
