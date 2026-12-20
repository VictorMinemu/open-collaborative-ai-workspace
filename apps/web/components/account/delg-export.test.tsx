import { randomUUID } from "node:crypto";
import { PersonalExportStatus } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { exportSelection, initialCategories, requestKey } from "@/lib/personal-export-queries";
import { CopyStatus, ExportSelection } from "./personal-export";

const noop = () => {};
const preview = (categories = initialCategories(), limit = false) =>
  renderToStaticMarkup(
    <ExportSelection
      categories={categories}
      update={noop}
      selected={null}
      select={noop}
      busy={false}
      limited={limit}
      onRequest={noop}
    />,
  );
it("explains all four categories and accepts an explicit smaller set, without assuming authorization", () => {
  const view = preview();
  for (const phrase of [
    "Personal memory",
    "My files",
    "My skills",
    "My tasks",
    "Prepare ZIP",
    "16 MiB",
    "512 MiB",
    "10,000",
    "24 hours",
  ])
    expect(view).toContain(phrase);
  expect(view).not.toMatch(/all your data|compliance|backup|credential.*included/iu);
  expect(preview([])).toMatch(/<button[^>]+disabled=""[^>]*>Prepare ZIP/u);
  expect(preview(["files"], true)).toContain("Choose fewer categories or items");
  const id = randomUUID();
  expect(exportSelection(["files"], [])).toBeNull();
  expect(exportSelection(["files", "tasks"], [{ category: "files", id }])).toBeNull();
  expect(exportSelection(["tasks"], [{ category: "files", id }])).toBeNull();
  expect(exportSelection(["files"], [{ category: "files", id }])).toEqual({
    categories: ["files"],
    selected: [{ category: "files", id }],
  });
  const first = requestKey(),
    second = requestKey();
  expect(second).not.toBe(first);
});
const base = {
  id: randomUUID(),
  categories: ["tasks"],
  cutoff: "2026-12-12T12:00:00.000Z",
  included: 2,
  excluded: [{ reason: "sensitive", count: 3 }],
};
const panel = (state: object, requested = false, installed = false) =>
  renderToStaticMarkup(
    <CopyStatus
      value={PersonalExportStatus.parse({ ...base, ...state })}
      busy={false}
      requested={requested}
      installed={installed}
      cancel={noop}
      download={noop}
    />,
  );
it("shows truthful progress, aggregate exclusions, server availability and explicit cancellation", () => {
  for (const status of ["queued", "preparing"]) {
    const current = panel({ status, completed: 0 });
    expect(current).toContain("Preparing your copy");
    if (status === "queued") {
      expect(current).toContain("Waiting for a progress update");
      expect(current).not.toContain("Waiting to start");
    } else {
      expect(current).toContain(`0 of ${base.included} items processed`);
    }
    expect(current).toContain("Cancel preparation");
    expect(current).not.toContain("Download ZIP");
  }
  const ready = {
    status: "ready",
    sha256: "a".repeat(64),
    bytes: 5821,
    expiresAt: "2026-12-13T12:00:00.000Z",
  };
  const available = panel(ready);
  const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
    .formatToParts(new Date(ready.expiresAt))
    .find((v) => v.type === "timeZoneName");
  if (!zone) throw new Error("Missing local time zone");
  expect(available).toContain(zone.value);
  for (const phrase of [
    "Ready to download",
    "Download ZIP",
    "Remove copy",
    "Sensitive",
    "Cutoff",
    "Expires",
    "SHA-256",
  ])
    expect(available).toContain(phrase);
  expect(available).not.toContain(base.id);
  expect(panel({ ...ready, transfer: "disconnected" })).toContain("Request another download");
  const later = panel({ ...ready, requiresOriginalSession: true });
  expect(later).not.toContain("Download ZIP");
  expect(later).toContain("Remove copy");
  expect(panel(ready, true)).toContain("Download requested");
  expect(panel(ready, true)).not.toMatch(/download complete|saved to/iu);
  expect(panel(ready, true, true)).toContain("ZIP saved");
  expect(panel(ready, true, true)).not.toContain("browser");
  const previous = panel({ ...ready, transfer: "completed" }, false, true);
  expect(previous).not.toContain("ZIP saved");
  expect(previous).not.toContain("browser");
  for (const status of ["expired", "changed", "cancelled", "failed", "cleanup"]) {
    const terminal = panel({
      status,
      reason: ["expired", "changed", "cancelled"].includes(status) ? status : "unavailable",
    });
    expect(terminal).not.toContain("Download ZIP");
    expect(terminal).toContain('<div role="status"');
    expect(terminal).not.toContain('<aside role="status"');
    if (status === "changed") expect(terminal).toContain("An item changed. Prepare a new copy.");
  }
});
