import {
  canonicalJson,
  FolderApplyIntent,
  FolderApplyPermit,
  type FolderApplyReport,
  FolderResultGrant,
} from "@ocw/contracts";
import type { FolderComparison, FolderComparisonItem, FolderSelection } from "@ocw/contracts/folder-native";
import { expect } from "vitest";
import { FolderApply } from "./apply.js";
import { FolderReview } from "./review.js";
import { reviewFixture } from "./review-fixture.js";

export type Change = FolderComparisonItem["change"]["kind"];
export function proof(p: FolderComparison) {
  const { target, digest, previewId } = p;
  return { target, digest, previewId };
}
export function selection(p: FolderComparison, ...kinds: Change[]): FolderSelection {
  return {
    ...proof(p),
    choices: p.items
      .filter((i) => !kinds.length || kinds.includes(i.change.kind))
      .map((i) => ({
        itemId: i.itemId,
        decision: "apply" as const,
        remove: i.change.kind === "removed" || i.change.kind === "renamed",
      })),
  };
}
export function ticket(p: { ticket: string; digest: string }) {
  return { ticket: p.ticket, digest: p.digest };
}
export async function applyFixture() {
  const f = await reviewFixture();
  const review = new FolderReview(f.roots, f.link),
    apply = new FolderApply(review);
  const permits = new Map<string, FolderApplyPermit>(),
    acknowledged = new Map<string, FolderApplyReport>();
  const records: unknown[] = [];
  const events = {
    authorize: async (_n: number) => {},
    reporting: async (_report: FolderApplyReport) => {},
    calls: 0,
  };
  f.control.extra = async (route, body) => {
    records.push(body);
    const base = "results/" + f.target.resultId + "/";
    if (route === base + "apply") {
      const intent = FolderApplyIntent.parse(body);
      expect(intent).toMatchObject(f.target);
      const known = permits.get(intent.selectionId);
      const permit =
        known ??
        FolderApplyPermit.parse({ ...intent, expiresAt: new Date(Date.now() + 59000).toISOString() });
      expect(permit).toMatchObject(intent);
      permits.set(intent.selectionId, permit);
      await events.authorize(++events.calls);
      return permit;
    }
    if (route === base + "applied") {
      const report = body as FolderApplyReport;
      const { receipt } = report;
      const permit = permits.get(receipt.selectionId);
      expect(permit?.digest).toBe(report.digest);
      expect(permit?.itemIds).toEqual(receipt.items.map((i) => i.itemId));
      const saved = acknowledged.get(receipt.selectionId);
      if (saved) expect(canonicalJson(saved)).toEqual(canonicalJson(report));
      acknowledged.set(receipt.selectionId, report);
      const grant = FolderResultGrant.parse(f.control.grant);
      for (const item of grant.items) {
        const outcome = receipt.items.find((i) => i.itemId === item.itemId)?.outcome;
        if (outcome === "applied" || outcome === "kept") item.outcome = outcome;
      }
      f.control.grant = grant;
      await events.reporting(report);
      return { ok: true };
    }
    throw Error("Unknown fixture route");
  };
  const open = async (view = true) => {
    const p = await review.reviewFolderResult(f.target);
    if (view)
      for (const row of p.items)
        if (row.status === "ready" || row.status === "conflict")
          await review.detail({ ...proof(p), itemId: row.itemId });
    return p;
  };
  const run = async (p: FolderSelection) => apply.applyFolderSelection(ticket(await apply.prepare(p)));
  const volume = (await f.roots.pinFolderRoot(f.folderId)).volume;
  return { ...f, review, apply, permits, acknowledged, events, open, run, records, volume };
}
