import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { makeSelection, residualAccess, reviewMatchesSource } from "@/lib/file-sharing-queries";
import { ShareAccess } from "./share-access";
import { ReviewedAccess, ShareEditor } from "./share-editor";

const folderId = randomUUID(),
  id = randomUUID();
const source = {
  folder: { id: folderId, path: "Notes/", generation: 3 },
  items: [
    { id, name: "Review.md", version: 1, canEdit: true, bytes: 111 },
    { id: randomUUID(), name: "Archive.pdf", version: 6, canEdit: false, bytes: 220 },
  ],
  restricted: true,
};
it("presents safe server distinctions for namesakes in the same share directory", () => {
  const people = [
    { id, name: "Morgan", detail: "Developer · joined 2026-11-10 12:00 UTC" },
    { id: randomUUID(), name: "Morgan", detail: "Team Lead · joined 2026-11-11 12:00 UTC" },
  ];
  const view = renderToStaticMarkup(
    <ShareEditor
      source={source}
      target={{ folderId }}
      choices={{ people, teams: [], channels: [] }}
      busy={false}
      onReview={() => {}}
    />,
  );
  for (const person of people) expect(view).toContain(`Morgan · ${person.detail}`);
});
it("repeats the exact kind, name and distinction in the reviewed audience", () => {
  const selection = makeSelection({ folderId }, source, [id], "viewer");
  if (!selection) throw new Error("Expected a selected file");
  for (const [kind, label] of [
    ["team", "Team"],
    ["channel", "Channel"],
    ["person", "Person"],
  ] as const) {
    const detail =
      kind === "team"
        ? "@orders"
        : kind === "channel"
          ? "Private · created 2026-12-03 13:30 UTC"
          : "Member · joined 2026-12-02 12:30 UTC";
    const html = renderToStaticMarkup(
      <ReviewedAccess
        source={source}
        review={{
          request: { subject: { kind, id }, selection, role: "viewer" },
          receipt: {
            receiptId: randomUUID(),
            commitment: "1".repeat(64),
            expiresAt: "2026-12-18T05:13:00.000Z",
          },
          readers: [{ id, name: "Morgan" }],
          items: source.items.slice(0, 1),
          subjectName: "Morgan",
          subjectDetail: detail,
        }}
        busy={false}
        onBack={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(html).toContain(label);
    expect(html).toContain("Notes/");
    expect(html).toContain("1 of 2 eligible files selected");
    expect(html).toContain("Some files in this folder cannot be shared.");
    expect(html).toContain("Review.md");
    expect(html).not.toContain("Archive.pdf");
    expect(html).toContain(`Morgan · ${detail}`);
    expect(html).not.toContain(id);
  }
});
it("binds owner-only folder context to the same generation, relative location and selected item", () => {
  const selection = makeSelection({ folderId }, source, [id], "viewer");
  if (selection?.kind !== "folder") throw new Error("Expected folder selection");
  const review = {
    request: { selection, subject: { kind: "person" as const, id }, role: "viewer" as const },
    items: source.items.slice(0, 1),
  };
  expect(reviewMatchesSource(source, review)).toBe(true);
  for (const folder of [
    { ...source.folder, id: randomUUID() },
    { ...source.folder, generation: 4 },
  ])
    expect(reviewMatchesSource({ ...source, folder }, review)).toBe(false);
  const item = review.items[0];
  if (!item) throw new Error("No review item");
  for (const delta of [
    { id: randomUUID() },
    { version: 2 },
    { name: "Renamed.md" },
    { relativeFolder: "Elsewhere/" },
    { bytes: 112 },
  ])
    expect(reviewMatchesSource(source, { ...review, items: [{ ...item, ...delta }] })).toBe(false);
  expect(reviewMatchesSource(null, review)).toBe(false);
  const single = { item, canEdit: true };
  const file = makeSelection({ ref: { root: "saved", savedFileId: id } }, single, [], "editor");
  if (file?.kind !== "file") throw new Error("Expected saved file selection");
  const one = { ...review, request: { ...review.request, selection: file, role: "editor" as const } };
  expect(reviewMatchesSource(single, one)).toBe(true);
  expect(reviewMatchesSource({ ...single, canEdit: false }, one)).toBe(false);
  expect(reviewMatchesSource(source, one)).toBe(false);
  expect(reviewMatchesSource(single, review)).toBe(false);
});
it("defaults to no file, pins selected versions and limits the role to the weakest file", () => {
  const target = { folderId };
  expect(makeSelection(target, source, [], "viewer")).toBeNull();
  expect(makeSelection(target, source, [id], "editor")).toEqual({
    kind: "folder",
    folderId,
    generation: 3,
    items: [{ savedFileId: id, version: 1 }],
  });
  expect(
    makeSelection(
      target,
      source,
      source.items.map((f) => f.id),
      "editor",
    ),
  ).toBeNull();
  expect(makeSelection(target, source, [randomUUID()], "viewer")).toBeNull();
  expect(makeSelection({ folderId: randomUUID() }, source, [id], "viewer")).toBeNull();
});
it("shows all live grant paths and confirms only the path being narrowed or removed", () => {
  const user = randomUUID();
  const team = {
    grantId: randomUUID(),
    revision: 1,
    subject: { kind: "team" as const, id: randomUUID() },
    subjectName: "Accounting",
    role: "editor" as const,
  };
  const person = {
    grantId: randomUUID(),
    revision: 1,
    subject: { kind: "person" as const, id: user },
    subjectName: "Ana",
    role: "viewer" as const,
  };
  const access = {
    grants: [team, person],
    readers: [{ id: user, name: "Ana", via: [team.grantId, person.grantId] }],
  };
  const html = renderToStaticMarkup(<ShareAccess access={access} onAction={() => {}} busy={false} />);
  for (const word of [
    "Manage access",
    "Accounting",
    "Ana",
    "Editor",
    "Viewer",
    "Remove access",
    "Change to viewer",
  ])
    expect(html).toContain(word);
  expect(html).not.toContain(user);
  expect(
    residualAccess(
      access,
      { grants: [person], readers: [{ id: user, name: "Ana", via: [person.grantId] }] },
      team.grantId,
    ),
  ).toEqual(["Ana — Still has access through a direct grant"]);
  expect(residualAccess(access, { grants: [], readers: [] }, team.grantId)).toEqual(["Ana — Access removed"]);
});
