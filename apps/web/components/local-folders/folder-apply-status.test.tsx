import { randomUUID } from "node:crypto";
import type {
  FolderAppliedSelection,
  FolderRecoveryItem,
  FolderSelectionChoice,
} from "@ocw/contracts/folder-native";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { comparisonFixture } from "./comparison-fixture";
import { ApplyControls, DiscardWarning, FolderApplyStatus } from "./folder-apply-status";
import { RecoveryRow, saveRecovery } from "./folder-recovery-dialog";
import { confirmSelection, discardReturned, reviewSelection } from "./review-api";
import { at, now } from "./status-fixture";

it("asks only for the exact selection, tolerates cancellation and withholds a second Apply when the receipt is unknown", async () => {
  const { context, preview, bridge, edited, renamed, target } = comparisonFixture();
  const choices = new Map<string, FolderSelectionChoice>([
    [edited, { itemId: edited, decision: "keep" }],
    [renamed, { itemId: renamed, decision: "apply", remove: true }],
  ]);
  const viewed = new Set(choices.keys());
  const selection = reviewSelection(preview, choices, viewed, now)!;
  const applyFolderSelection = vi.fn(bridge.applyFolderSelection);
  await expect(
    confirmSelection(context, { ...bridge, applyFolderSelection }, preview, choices, viewed, () => false),
  ).rejects.toThrow();
  expect(applyFolderSelection).not.toHaveBeenCalled();
  const result = await confirmSelection(
    context,
    { ...bridge, applyFolderSelection },
    preview,
    choices,
    viewed,
  );
  expect(applyFolderSelection).toHaveBeenCalledExactlyOnceWith(selection);
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["kept", "applied"]);
  for (const code of ["cancelled", "stale", "changed", "expired"] as const) {
    await expect(
      confirmSelection(
        context,
        { ...bridge, applyFolderSelection: async () => ({ kind: "refused", code }) },
        preview,
        choices,
        viewed,
      ),
    ).rejects.toMatchObject({ code });
  }
  for (const receipt of [
    { ...result.receipt, resultId: randomUUID() },
    { ...result.receipt, generation: target.generation + 1 },
    { ...result.receipt, items: [] },
    { ...result.receipt, items: [...result.receipt.items].reverse() },
  ])
    await expect(
      confirmSelection(
        context,
        { ...bridge, applyFolderSelection: async () => ({ ...result, receipt }) },
        preview,
        choices,
        viewed,
      ),
    ).rejects.toThrow();
  const html = (picks: Map<string, FolderSelectionChoice>, pending = false) =>
    renderToStaticMarkup(
      <ApplyControls
        preview={preview}
        choices={picks}
        viewed={viewed}
        now={now}
        pending={pending}
        cancel={vi.fn()}
        apply={vi.fn()}
      />,
    );
  expect(html(new Map())).toMatch(/disabled=""[^>]*>Apply selected/);
  for (const phrase of ["2 selected", "1 removed", "4 unresolved", "unsaved"])
    expect(html(choices)).toContain(phrase);
  expect(html(choices, true)).toContain("Cancel remaining");
});
it("reports each outcome, differentiates a lost acknowledgment and offers recovery and a fresh comparison", () => {
  const { preview, target } = comparisonFixture();
  const outcomes = ["applied", "kept", "conflict", "pending", "failed"] as const;
  const result: FolderAppliedSelection = {
    kind: "applied-selection",
    receipt: {
      selectionId: randomUUID(),
      resultId: target.resultId,
      generation: target.generation,
      items: outcomes.map((outcome, i) => ({ outcome, itemId: preview.items[i]!.itemId })),
    },
    pendingSync: false,
  };
  const markup = (pendingSync: boolean) =>
    renderToStaticMarkup(
      <FolderApplyStatus
        preview={preview}
        result={{ ...result, pendingSync }}
        compare={vi.fn()}
        recovery={<button type="button">View recovery copies</button>}
      />,
    );
  for (const phrase of [
    "Applied",
    "Kept local",
    "Conflict",
    "Pending",
    "Failed",
    "Compare again",
    "Retry remaining",
    "View recovery copies",
  ])
    expect(markup(false)).toContain(phrase);
  expect(markup(true)).toContain("Checking applied files");
  expect(markup(true)).not.toContain("Retry remaining");
});
it("discards only a confirmed, current retained generation, never a dialog dismissal or an expired result", async () => {
  const { context, target } = comparisonFixture();
  const send = vi.fn(async () => ({ ok: true as const }));
  const status = context.status;
  const warning = renderToStaticMarkup(
    <DiscardWarning status={status} origin="Studio" confirm={vi.fn()} cancel={vi.fn()} pending={false} />,
  );
  for (const phrase of [
    "generation 7",
    target.resultId.slice(0, 8),
    status.expiresAt!,
    "Cancel",
    "Confirm discard",
    "recovery",
  ])
    expect(warning).toContain(phrase);
  expect(send).not.toHaveBeenCalled();
  await expect(discardReturned({ ...status, expiresAt: at(-1) }, send, now)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await discardReturned(status, send, now);
  const { resultId, ...ref } = target;
  expect(send).toHaveBeenCalledExactlyOnceWith("/api/v1/local-folders/results/" + resultId + "/discard", {
    ...ref,
    confirm: true,
  });
});
it("keeps a late save private, digest bound and available after partial recovery or cancellation", async () => {
  const { context, device, bridge } = comparisonFixture();
  const address = { originDeviceId: device.deviceId, folderId: context.status.folderId, revision: 4 };
  const item: FolderRecoveryItem = {
    id: randomUUID(),
    createdAt: at(-5000),
    bytes: 10,
    path: "chapter.md",
    sha256: "ab".repeat(32),
    lateSave: true,
  };
  const markup = renderToStaticMarkup(<RecoveryRow item={item} save={vi.fn()} busy={false} />);
  expect(markup).toContain("chapter.md");
  expect(markup).toContain("Late");
  expect(markup).toContain("Save a copy");
  expect(markup).not.toContain("Delete");
  const saveFolderRecovery = vi.fn(async () => ({
    kind: "copied" as const,
    id: item.id,
    path: "another.md",
  }));
  const save = (path: string) =>
    saveRecovery({ ...bridge, saveFolderRecovery }, context.scope, address, item, path);
  for (const path of ["chapter.md", "../outside.md", "/where"]) await expect(save(path)).rejects.toThrow();
  expect(saveFolderRecovery).not.toHaveBeenCalled();
  await save("another.md");
  expect(saveFolderRecovery).toHaveBeenCalledExactlyOnceWith({
    ...address,
    id: item.id,
    sha256: item.sha256,
    path: "another.md",
  });
  saveFolderRecovery.mockResolvedValueOnce({ kind: "copied", id: randomUUID(), path: "extra.md" });
  await expect(save("extra.md")).rejects.toThrow();
});
