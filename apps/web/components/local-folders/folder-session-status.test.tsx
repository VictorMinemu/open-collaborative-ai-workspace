import { randomUUID } from "node:crypto";
import type { FolderSessionStatus as Status } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FolderSessionStatus, folderLabel } from "./folder-session-status";
import { mergeStatuses, sourceHeld } from "./snapshot-api";
import { at, now, released, sessionStatus } from "./status-fixture";

const html = (status: Status, connected = true) =>
  renderToStaticMarkup(
    <FolderSessionStatus
      status={status}
      now={now}
      service="Build studio"
      origin="Writing laptop"
      connected={connected}
      onRetry={vi.fn()}
      onClose={vi.fn()}
    />,
  );
it("shows the same busy status and baseline from preparation through both independent release conditions", () => {
  const r = sessionStatus();
  for (const [phase, message] of [
    ["preparing", "Preparing"],
    ["staged", "Checking"],
    ["executing", "Last contact"],
    ["closing", "Waiting for server to stop"],
    ["stopped", "Saving returned changes"],
  ] as const) {
    const row = { ...r, phase };
    expect(folderLabel(row)).toBe("In use on server");
    expect(sourceHeld(row)).toBe(true);
    const page = html(row);
    for (const text of ["In use on server", "Build studio", "10 min", r.baseline.slice(0, 12), message])
      expect(page).toContain(text);
    expect(page).not.toContain("Changes ready");
  }
  expect(html({ ...r, phase: "closing", resultId: randomUUID() })).not.toContain("Changes ready");
  expect(html({ ...r, phase: "stopped", returnFailed: true })).toContain("Retry");
  expect(html({ ...r, phase: "closing", disposition: "discarded" })).toContain("Waiting for server to stop");
});
it("preserves the busy explanation during disconnection and gives the original device its independent release state", () => {
  const r = sessionStatus();
  for (const htmlText of [html({ ...r, lastContactAt: at(-300000) }), html(r, false)]) {
    expect(htmlText).toContain("The folder is still locked. Reconnect the server to verify it stopped.");
    expect(htmlText).toContain("Retry status");
    expect(htmlText).toContain("Operator guidance");
    expect(htmlText).not.toContain("Force");
  }
  const waiting = released(r, { originReleasedAt: null });
  expect(sourceHeld(waiting)).toBe(true);
  expect(html(waiting)).toContain("Changes ready");
  expect(html(waiting)).toContain("Waiting for Writing laptop");
  expect(html(waiting)).not.toContain("Apply selected");
  expect(sourceHeld(released(r))).toBe(false);
  expect(html(released(r))).toContain("Review on Writing laptop");
  for (const [disposition, label] of [
    ["empty", "No changes"],
    ["discarded", "Discarded"],
    ["applied", "Review complete"],
    ["expired", "Expired"],
  ] as const)
    expect(html(released(r, { disposition, resultId: null, expiresAt: null }))).toContain(label);
});
it("does not resurrect an older response or leak removed private rows while a new generation is active", () => {
  const old = sessionStatus(),
    done = released(old);
  const active = sessionStatus({ folderId: old.folderId, originDeviceId: old.originDeviceId, generation: 8 });
  expect(mergeStatuses([done], [old])).toEqual([done]);
  expect(mergeStatuses([done, active], [old])).toContainEqual(active);
  expect(mergeStatuses([done], [{ ...done, originReleasedAt: null }])).toEqual([done]);
  expect(
    mergeStatuses([done], [{ ...done, disposition: "discarded", resultId: null }])?.[0]?.disposition,
  ).toBe("discarded");
  const complete = { ...done, disposition: "applied" as const, resultId: null };
  expect(mergeStatuses([complete], [done])).toEqual([complete]);
  expect(mergeStatuses([active], [])).toEqual([]);
  expect(
    mergeStatuses([active], [sessionStatus({ folderId: active.folderId, originDeviceId: randomUUID() })]),
  ).not.toContainEqual(active);
});
