import type { PersonTrustList } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { withTrust } from "@/lib/person-trust-queries";
import { PeopleTrustList, trustRows } from "./people-trust-settings";

const at = "2026-12-29T00:00:00.000Z";
const id = (n: number) => `0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5${n}`;
const list: PersonTrustList = {
  maximum: "always",
  people: [
    { userId: id(1), name: "Guille", level: "ask", updatedAt: at },
    { userId: id(2), name: "Nacho Villa", level: "always", updatedAt: at },
  ],
};
const members = [
  { userId: id(0), displayName: "Víctor Ruiz" },
  { userId: id(1), displayName: "Guille" },
  { userId: id(2), displayName: "Nacho Villa" },
  { userId: id(3), displayName: "Víctor Sanz" },
];
const render = (l: PersonTrustList, query = "") =>
  renderToStaticMarkup(
    <PeopleTrustList
      list={l}
      rows={trustRows(l, members, id(0), query)}
      query={query}
      onQuery={vi.fn()}
      saving={null}
      onChange={vi.fn()}
    />,
  );

describe("Settings › Requests from people (ADR-0151)", () => {
  it("lists only the people with a choice of their own, and finds anybody else but oneself", () => {
    expect(trustRows(list, members, id(0), "").map((r) => r.name)).toEqual(["Nacho Villa"]);
    expect(trustRows(list, members, id(0), "victor")).toEqual([
      { userId: id(3), name: "Víctor Sanz", level: "ask" },
    ]);
    expect(render({ ...list, people: [] })).toContain("asks you about everyone");
    expect(render(list, "zoe")).toContain("Nobody has that name.");
  });

  it("shows the organization's limit instead of a choice that would not count", () => {
    const limited = render({ ...list, maximum: "ask" });
    expect(limited).toContain("not available");
    expect(limited).toContain('data-level="ask"');
    const off = render({ ...list, maximum: "off" });
    expect(off).toContain("turned off messages");
    expect(off).not.toContain("people-trust-search");
  });

  it("keeps one row per person after a save", () => {
    const next = withTrust(list, { userId: id(2), name: "Nacho Villa", level: "ask", updatedAt: at });
    expect(next.people.map((p) => p.level)).toEqual(["ask", "ask"]);
  });
});
