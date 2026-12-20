import { createHash, randomUUID } from "node:crypto";
import type { FolderWriteDetail, FolderWriteReview as Review } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FolderComparison, folderReviewAllowed, verifiedFolderReview } from "./folder-write-review";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const ownerId = randomUUID();
const approvalId = randomUUID(),
  actionHash = digest("approval"),
  folderId = randomUUID();
const path = "section/example.txt",
  text = "New words\n".repeat(3200) + "<b>final edit</b>",
  original = "Old words\n".repeat(6450) + "before <b>edit</b>";
const proposal: FolderWriteDetail = {
  alias: "Work notes",
  deviceName: "Test laptop",
  revision: 5,
  call: { op: "write", folderId, path, before: { kind: "existing", sha256: digest(original) }, text },
  sha256: digest(text),
};
const review: Review = {
  approvalId,
  actionHash,
  path,
  revision: 5,
  folderId,
  before: { kind: "existing", sha256: digest(original), text: original },
};
const subject = {
  approvalId,
  actionHash,
  folder: proposal,
  bot: "Scout",
  owner: "Alex",
  ownerId,
  expiresAt: new Date(Date.now() + 60000).toISOString(),
};
it("checks both full byte strings, escapes them, and never drops the final line or asks for broader consent", async () => {
  expect(await verifiedFolderReview(subject, review)).toBe(true);
  const long = "Y".repeat(64500) + "before <b>edit</b>";
  const sha256 = digest(long);
  expect(
    await verifiedFolderReview(
      {
        ...subject,
        folder: { ...proposal, call: { ...proposal.call, before: { kind: "existing", sha256 } } },
      },
      { ...review, before: { kind: "existing", sha256, text: long } },
    ),
  ).toBe(true);
  const html = renderToStaticMarkup(<FolderComparison subject={subject} review={review} />);
  for (const piece of [
    proposal.deviceName,
    proposal.alias,
    "Scout",
    "Alex",
    path,
    digest(original),
    digest(text),
    "&lt;b&gt;edit&lt;/b&gt;",
    "&lt;b&gt;final edit&lt;/b&gt;",
    "Old words\n".repeat(6450),
    "New words\n".repeat(3200),
  ])
    expect(html.includes(piece)).toBe(true);
  expect(html.includes("<b>edit")).toBe(false);
  expect(/Always|For this task|For one hour|Apply|truncated/.test(html)).toBe(false);
});
it("keeps approval unavailable on a stale hash, mixed device revision, missing bytes or wrong owner", async () => {
  for (const changed of [
    { approvalId: randomUUID() },
    { actionHash: digest("other") },
    { folderId: randomUUID() },
    { revision: 6 },
    { path: "other.txt" },
    { before: { kind: "absent" } },
    {
      before: {
        kind: "existing",
        text: "Bearer syntheticTestStringTooLong",
        sha256: digest("Bearer syntheticTestStringTooLong"),
      },
    },
    { before: { kind: "existing", text: "another", sha256: digest(original) } },
  ]) {
    expect(await verifiedFolderReview(subject, { ...review, ...changed })).toBe(false);
  }
  expect(
    await verifiedFolderReview({ ...subject, folder: { ...proposal, sha256: digest("different") } }, review),
  ).toBe(false);
  expect(folderReviewAllowed(subject, ownerId, "pending")).toBe(true);
  expect(folderReviewAllowed(subject, randomUUID(), "pending")).toBe(false);
  expect(folderReviewAllowed(subject, ownerId, "expired")).toBe(false);
  expect(folderReviewAllowed({ ...subject, expiresAt: new Date(1).toISOString() }, ownerId, "pending")).toBe(
    false,
  );
  expect(folderReviewAllowed(null, ownerId, "pending")).toBe(false);
});
it("shows a create only after verified absence and hides it if a prior file appears", async () => {
  const create = {
    ...subject,
    folder: { ...proposal, call: { ...proposal.call, before: { kind: "absent" as const } } },
  };
  const absence = { ...review, before: { kind: "absent" as const } };
  expect(await verifiedFolderReview(create, absence)).toBe(true);
  expect(await verifiedFolderReview(create, review)).toBe(false);
  const html = renderToStaticMarkup(<FolderComparison subject={create} review={absence} />);
  expect(html).toContain("No file exists at this location.");
  expect(html).toContain("Create");
});
