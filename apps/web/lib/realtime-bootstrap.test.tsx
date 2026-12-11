import { EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { importKeys } from "./import-queries";
import { onboardingKeys } from "./onboarding-queries";
import { proposalKeys } from "./proposal-queries";
import { onBootstrapFrame, onBootstrapResync } from "./realtime";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * 07.26-31 (D-01, D-60; UI-SPEC § 9 Realtime): a frame on the person's `user:` topic refreshes only what it names. The
 * frames carry ids only; `onBootstrapFrame` reads nothing else and only invalidates (every read is the owner-only API).
 * realtime.tsx writes the § 3.8 keys as literals; this test holds them to the feature modules' own keys.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const IMPORT = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b1";
const PROPOSAL = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000c1";
const NOTICE = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000d1";
const OTHER = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000e1";

let seq = 0;
const ev = (type: string, data: unknown): TopicFrame =>
  ({ op: "ev", topic: `user:${OTHER}`, seq: ++seq, type, data }) as TopicFrame;

/** A real client seeded with every key a frame could touch, with `invalidateQueries` spied. */
function seeded() {
  const qc = new QueryClient();
  for (const key of [
    onboardingKeys.state(AGENT),
    onboardingKeys.state(OTHER),
    importKeys.one(IMPORT),
    importKeys.one(OTHER),
    importKeys.list(AGENT),
    importKeys.list(OTHER),
    proposalKeys.list("all"),
    proposalKeys.list("pending"),
    proposalKeys.one(PROPOSAL),
    proposalKeys.one(OTHER),
    proposalKeys.mine,
    ["unrelated"],
  ]) {
    qc.setQueryData(key, { seeded: true });
  }
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const keys = () => invalidate.mock.calls.map((c) => c[0]?.queryKey);
  /** The seeded queries a call invalidated. */
  const stale = () =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);
  return { qc, invalidate, keys, stale };
}

describe("onBootstrapFrame", () => {
  it("onboarding.updated invalidates ['onboarding', agentId]", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, { agentId: AGENT }));
    expect(keys()).toEqual([["onboarding", AGENT]]);
    expect(stale()).toEqual([onboardingKeys.state(AGENT)]);
  });

  it("assistant_import.updated invalidates ['import', id] and ['imports', agentId], and nothing else", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { importId: IMPORT, agentId: AGENT }));
    expect(keys()).toEqual([
      ["import", IMPORT],
      ["imports", AGENT],
    ]);
    expect(stale()).toEqual([importKeys.one(IMPORT), importKeys.list(AGENT)]);
  });

  it("connector_proposal.updated invalidates the proposal keys", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.connectorProposalUpdated, { proposalId: PROPOSAL }));
    expect(keys()).toEqual([
      ["connector-proposal", PROPOSAL],
      ["connector-proposals"],
      ["my-connector-proposals"],
    ]);
    expect(stale()).toEqual([
      proposalKeys.list("all"),
      proposalKeys.list("pending"),
      proposalKeys.one(PROPOSAL),
      proposalKeys.mine,
    ]);
  });

  it("a connector.proposed notice refreshes the admin lists; approved, rejected or expired the person's own", () => {
    const notice = (kind: string) => ev(EventTypes.noticeCreated, { noticeId: NOTICE, kind, silent: false });
    const proposed = seeded();
    onBootstrapFrame(proposed.qc, notice("connector.proposed"));
    expect(proposed.keys()).toEqual([["connector-proposals"]]);
    for (const kind of ["connector.approved", "connector.rejected", "connector.expired"]) {
      const decided = seeded();
      onBootstrapFrame(decided.qc, notice(kind));
      expect(decided.keys()).toEqual([["my-connector-proposals"]]);
    }
  });

  it("any other notice, another event, an ephemeral frame or a frame missing its id invalidates nothing", () => {
    const { qc, invalidate } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.noticeCreated, { noticeId: NOTICE, kind: "mention", silent: false }));
    onBootstrapFrame(qc, ev(EventTypes.noticeCreated, { noticeId: NOTICE, silent: false }));
    onBootstrapFrame(qc, ev(EventTypes.messageCreated, { agentId: AGENT }));
    onBootstrapFrame(qc, {
      op: "eph",
      topic: `user:${OTHER}`,
      type: EventTypes.onboardingUpdated,
      data: { agentId: AGENT },
    } as TopicFrame);
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, {}));
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, { agentId: "not-an-id" }));
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, null));
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { importId: IMPORT }));
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { agentId: AGENT }));
    onBootstrapFrame(qc, ev(EventTypes.connectorProposalUpdated, {}));
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("onBootstrapResync", () => {
  it("a resync (missed events) refreshes every onboarding, import and proposal key", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapResync(qc);
    expect(keys()).toEqual([
      ["onboarding"],
      ["import"],
      ["imports"],
      ["connector-proposal"],
      ["connector-proposals"],
      ["my-connector-proposals"],
    ]);
    expect(stale()).not.toContainEqual(["unrelated"]);
    expect(stale()).toHaveLength(11);
  });
});
