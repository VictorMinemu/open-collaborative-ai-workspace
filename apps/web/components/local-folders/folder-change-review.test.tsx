import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { comparisonFixture } from "./comparison-fixture";
import { ComparisonRows, FolderReviewEntry, ReviewPanes } from "./folder-change-review";
import { FolderConflict } from "./folder-conflict";
import { loadComparison, loadDetail, reviewSelection } from "./review-api";
import { now } from "./status-fixture";

it("keeps browser and peer screens free of filenames, file links and local actions", async () => {
  const { context, device, bridge, preview } = comparisonFixture();
  const markup = renderToStaticMarkup(
    <FolderReviewEntry origin="Studio" canReview={false} remaining={6} open={vi.fn()} />,
  );
  expect(markup).toContain("Review on Studio");
  expect(markup).not.toMatch(/essay|<a |Review changes|Apply|script>/);
  const call = vi.fn(bridge.compareFolderResult);
  for (const value of [
    null,
    { ...device, deviceId: randomUUID() },
    { ...device, ownerId: randomUUID() },
    { ...device, organizationId: randomUUID() },
    { ...device, connected: false },
    { ...device, local: [] },
    { ...device, local: device.local.map((l) => ({ ...l, pendingSync: true })) },
  ]) {
    await expect(
      loadComparison(context, { ...bridge, localFolderDevice: async () => value, compareFolderResult: call }),
    ).rejects.toThrow();
  }
  expect(call).not.toHaveBeenCalled();
  const localFolderDevice = vi.fn().mockResolvedValueOnce(device).mockResolvedValueOnce(null);
  await expect(loadComparison(context, { ...bridge, localFolderDevice })).rejects.toThrow();
  expect(await loadComparison(context, bridge)).toEqual(preview);
});
it("refuses an unknown entry, wrong baseline, replaced result, expired proof or stale and incomplete local bytes", async () => {
  const { context, bridge, preview, detail, edited, target } = comparisonFixture();
  for (const change of [
    { baseline: "ab".repeat(32) },
    { folderId: randomUUID() },
    { validUntil: now },
    { target: { ...target, generation: 8 } },
    { items: [{ ...preview.items[0], status: "surprise" }] },
  ]) {
    await expect(
      loadComparison(context, {
        ...bridge,
        compareFolderResult: vi.fn().mockResolvedValue({ ...preview, ...change }),
      }),
    ).rejects.toThrow();
  }
  for (const change of [
    { target: { ...target, resultId: randomUUID() } },
    { digest: "ba".repeat(32) },
    { previewId: randomUUID() },
    { itemId: randomUUID() },
    { validUntil: now + 40000 },
    { base: null },
    { saved: "changed" },
    { returned: "short" },
    { destination: "unexpected" },
  ]) {
    await expect(
      loadDetail(
        context,
        { ...bridge, compareFolderFile: async () => ({ ...detail, ...change }) },
        preview,
        edited,
      ),
    ).rejects.toThrow();
  }
  expect(await loadDetail(context, bridge, preview, edited)).toEqual(detail);
});
it("shows plain marked text and modes, pairs both names and explains withheld, changed and removed entries", () => {
  const { preview, detail, edited, blocked, removed } = comparisonFixture();
  const rows = renderToStaticMarkup(
    <ComparisonRows preview={preview} current={edited} onSelect={vi.fn()} choices={new Map()} />,
  );
  for (const title of [
    "Added",
    "Edited",
    "Renamed",
    "Removed",
    "Mode changed",
    "Conflict",
    "Withheld",
    "draft.txt",
    "final.txt",
    "aria-current",
  ])
    expect(rows).toContain(title);
  expect(rows).not.toContain('aria-checked="true"');
  const item = preview.items[0]!;
  const comparison = renderToStaticMarkup(<ReviewPanes item={item} file={detail} />);
  for (const text of [
    "Base",
    "Saved locally",
    "Returned",
    "Wrap",
    "− old",
    "+ my save",
    "+ &lt;script&gt;",
    "0600",
    "0640",
  ])
    expect(comparison).toContain(text);
  expect(comparison).not.toMatch(/<script>|<img|<iframe|href=/);
  const actions = (id: string) =>
    renderToStaticMarkup(
      <FolderConflict
        item={preview.items.find((i) => i.itemId === id)!}
        choose={vi.fn()}
        compare={vi.fn()}
        enabled
      />,
    );
  const conflict = actions(edited);
  expect(conflict).toContain("Your saved version changed after this work started.");
  for (const text of ["Keep local", "Save a copy", "Compare again"]) expect(conflict).toContain(text);
  expect(conflict).not.toMatch(/Force|Overwrite|Apply edit/);
  expect(actions(blocked)).not.toMatch(/Remove file|Save a copy|Keep local/);
  expect(actions(removed)).toContain("Remove file");
});
it("requires a reviewed item, an explicit removal, no conflicting overwrite and an exclusive portable copy name", () => {
  const { preview, edited, removed, renamed, blocked, added } = comparisonFixture();
  const selected = (itemId: string, remove: boolean) => ({ itemId, decision: "apply" as const, remove });
  const seen = new Set([removed, renamed, edited, blocked]);
  const copy = (path: string) => ({ itemId: edited, decision: "copy" as const, path });
  for (const choice of [
    selected(edited, false),
    selected(removed, false),
    selected(renamed, false),
    selected(added, false),
    { itemId: blocked, decision: "keep" as const },
    copy("../outside"),
    copy("draft.txt"),
    copy("DRAFT.txt"),
    copy("final.txt"),
  ])
    expect(reviewSelection(preview, new Map([[choice.itemId, choice]]), seen, now)).toBeNull();
  const choices = new Map([
    [removed, selected(removed, true)],
    [renamed, selected(renamed, true)],
  ]);
  expect(reviewSelection(preview, choices, seen, now)?.choices.map((c) => c.itemId)).toEqual([
    renamed,
    removed,
  ]);
  expect(
    reviewSelection(preview, new Map([[edited, copy("essay-returned.md")]]), seen, now)?.choices[0],
  ).toEqual(copy("essay-returned.md"));
  expect(reviewSelection(preview, choices, seen, preview.validUntil)).toBeNull();
});
