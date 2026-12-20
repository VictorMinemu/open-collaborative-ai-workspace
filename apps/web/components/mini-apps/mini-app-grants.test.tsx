import { randomUUID } from "node:crypto";
import type { MiniAppAccessView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AccessImpact } from "./mini-app-share-dialog";

it("shows remaining readers, writers and exports after a removal with overlap and when final access ends", () => {
  const id = randomUUID();
  const view: MiniAppAccessView = {
    preview: "5".repeat(64),
    audienceRevision: 6,
    affected: 5,
    retained: 2,
    grants: [],
    collections: [{ id, label: "Visit plans", writable: true, exportable: true, recipient: false }],
    effective: [{ id, readers: 2, writers: 1, exporters: 0 }],
  };
  const render = (access: MiniAppAccessView) =>
    renderToStaticMarkup(<AccessImpact view={access} target="Support" removing />);
  const partial = render(view);
  for (const value of [
    "Who can open this app",
    "What they can change",
    "Support",
    "Visit plans",
    "2 people keep access through another grant.",
    "2 can read",
    "1 can edit",
    "0 can export",
    "Sharing an app does not grant access to its board.",
  ])
    expect(partial).toContain(value);
  expect(partial).not.toContain(id);
  const single = render({ ...view, retained: 1, effective: [{ id, readers: 1, writers: 1, exporters: 0 }] });
  expect(single).toContain("1 person keeps access through another grant.");
  expect(single).toContain("1 can read");
  const ended = render({ ...view, retained: 0, effective: [{ id, readers: 0, writers: 0, exporters: 0 }] });
  for (const value of [
    "No one keeps access through another grant.",
    "0 can read",
    "0 can edit",
    "0 can export",
  ])
    expect(ended).toContain(value);
});
