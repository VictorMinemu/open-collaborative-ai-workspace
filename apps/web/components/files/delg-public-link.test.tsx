import { randomUUID } from "node:crypto";
import { PublicFileDisclosure, PublicFileIssued } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { copyControl } from "@/lib/public-file-queries";
import { PublicDisclosure, PublicLinkList } from "./public-link-review";

const id = randomUUID(),
  expiry = new Date(Date.now() + 600000).toISOString();
const link = {
  linkId: randomUUID(),
  state: "active" as const,
  items: 1,
  createdAt: new Date().toISOString(),
  expiresAt: expiry,
};
const issued = PublicFileIssued.parse({
  link,
  origin: "https://downloads.example.net",
  token: `pf1.${"A".repeat(43)}`,
});
it("shows only the inspected versions and expiry and demands explicit consent again", () => {
  const review = PublicFileDisclosure.parse({
    request: {
      selection: { kind: "file", ref: { root: "saved", savedFileId: id }, version: 3 },
      hours: 24,
      policyRevision: 4,
    },
    receipt: { receiptId: randomUUID(), commitment: "a".repeat(64), expiresAt: expiry },
    expiresAt: expiry,
    items: [{ id, name: "Review.txt", version: 3, bytes: 64 }],
  });
  const html = renderToStaticMarkup(
    <PublicDisclosure review={review} busy={false} onConfirm={() => {}} onCancel={() => {}} />,
  );
  for (const word of [
    "Anyone with this link can download the selected files. They can keep a copy.",
    "Version 3",
    "Review.txt",
    "Create public link",
    "disabled",
    "checkbox",
  ])
    expect(html).toContain(word);
  for (const hidden of [id, issued.token, issued.origin, review.receipt.commitment])
    expect(html).not.toContain(hidden);
  const manage = renderToStaticMarkup(
    <PublicLinkList
      links={[link, { ...link, linkId: randomUUID(), state: "revoked" }]}
      busy={false}
      revoke={() => {}}
    />,
  );
  expect(manage.match(/Revoke link/g)).toHaveLength(1);
  // Neither the disclosure nor a history of ended links necessarily has
  // controls inside the scroll area. Their content still needs a tab stop.
  for (const [markup, name] of [
    [html, "Files in this public link"],
    [manage, "Public link history"],
  ] as const) {
    expect(markup).toContain(`aria-label="${name}"`);
    expect(markup).toMatch(/<ul[^>]*tabindex="0"/i);
  }
  expect(manage).not.toContain(issued.token);
  expect(manage).not.toContain(link.linkId);
});
it("lets only the explicit gesture copy a fragment and permanently discards it on close or background", async () => {
  const clicks = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValue(undefined);
  const control = copyControl(issued);
  expect(clicks).not.toHaveBeenCalled();
  expect(JSON.stringify(control)).not.toContain(issued.token);
  expect(await control.copy(clicks)).toBe(false);
  expect(await control.copy(clicks)).toBe(true);
  expect(clicks).toHaveBeenCalledWith(`${issued.origin}/shared-file#${issued.token}`);
  control.clear();
  expect(await control.copy(clicks)).toBe(false);
  expect(clicks).toHaveBeenCalledTimes(2);
});
