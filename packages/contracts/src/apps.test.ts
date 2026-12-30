import { describe, expect, it } from "vitest";
import {
  AppCard,
  AppCollection,
  AppCollections,
  AppDraft,
  AppQuery,
  appQueryProblems,
  checkAppValues,
  readAppValues,
} from "./apps";

const issues = AppCollection.parse({
  key: "issues",
  label: "Issues",
  fields: [
    { key: "title", label: "Title", type: "text", required: true },
    { key: "kind", label: "Kind", type: "choice", choices: ["bug", "idea"] },
    { key: "points", label: "Points", type: "number" },
    { key: "due", label: "Due", type: "date" },
    { key: "tags", label: "Tags", type: "choices", choices: ["web", "mobile"] },
    { key: "extra", label: "Extra", type: "json" },
  ],
});

describe("app collections", () => {
  it("defaults to shared rows and refuses names every row already has", () => {
    expect(issues).toMatchObject({ sees: "everyone", changes: "everyone", adds: "everyone" });
    const bad = AppCollection.safeParse({
      key: "x",
      label: "X",
      fields: [{ key: "version", label: "V", type: "text" }],
    });
    expect(bad.error?.issues[0]?.message).toContain("already exists on every row");
  });

  it("refuses repeated keys and choices without a list", () => {
    expect(AppCollections.safeParse([issues, issues]).success).toBe(false);
    expect(
      AppCollection.safeParse({ key: "x", label: "X", fields: [{ key: "a", label: "A", type: "choice" }] })
        .success,
    ).toBe(false);
  });

  it("takes one emoji as an icon and nothing that could be markup", () => {
    const draft = { name: "Trucks", html: "<p>x</p>", collections: [] };
    expect(AppDraft.safeParse({ ...draft, icon: "🚚" }).success).toBe(true);
    expect(AppDraft.safeParse({ ...draft, icon: "👩‍🔧" }).success).toBe(true);
    expect(AppDraft.safeParse({ ...draft, icon: "<b>" }).success).toBe(false);
  });
});

describe("row values", () => {
  it("accepts a good row and names every problem of a bad one", () => {
    expect(checkAppValues(issues, { title: "Slow", kind: "bug", points: 3, tags: ["web"] })).toEqual({
      ok: true,
      values: { title: "Slow", kind: "bug", points: 3, tags: ["web"] },
    });
    const bad = checkAppValues(issues, { kind: "chore", points: "3", due: "31/01/2027", owner: "x" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.problems).toHaveLength(5);
      expect(bad.problems.join("\n")).toContain('"kind" takes one of: bug, idea');
      expect(bad.problems.join("\n")).toContain('"owner" is not a field of issues');
      expect(bad.problems.join("\n")).toContain('"title" is required');
    }
  });

  it("changes only what it is given, clears with null and keeps values of removed fields", () => {
    const before = { title: "Slow", points: 3, old_field: "kept" };
    expect(checkAppValues(issues, { points: null }, before)).toEqual({
      ok: true,
      values: { title: "Slow", old_field: "kept" },
    });
    expect(checkAppValues(issues, { title: " " }, before).ok).toBe(false);
  });

  it("lets an old row without a newly required field be changed", () => {
    expect(checkAppValues(issues, { points: 1 }, { kind: "bug" }).ok).toBe(true);
  });

  it("reads a stored row tolerantly", () => {
    expect(readAppValues(issues, { title: "Slow", points: "three", old_field: 1 })).toEqual({
      title: "Slow",
    });
  });
});

describe("queries", () => {
  it("refuses unknown fields and mismatched operators", () => {
    const query = AppQuery.parse({
      collection: "issues",
      where: [
        { field: "nope", op: "eq", value: 1 },
        { field: "kind", op: "in", value: "bug" },
        { field: "kind", op: "empty" },
        { field: "created_at", op: "gt", value: "2027-01-01T00:00:00Z" },
      ],
      sort: [{ field: "missing" }],
    });
    expect(appQueryProblems(issues, query)).toEqual([
      '"nope" is not a field of issues',
      '"in" needs a list',
      '"missing" is not a field of issues',
    ]);
  });
});

it("reads an answer of a newer server", () => {
  const card = AppCard.parse({
    id: "0198c0de-0000-7000-8000-000000000001",
    name: "Trucks",
    icon: "🚚",
    description: "",
    owner: null,
    role: "something_new",
    reach: "galaxy",
    rows: 1,
    updatedAt: "2027-01-01T00:00:00Z",
    later: true,
  });
  expect(card.role).toBe("something_new");
});
