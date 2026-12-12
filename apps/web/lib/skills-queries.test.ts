import { EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { onBootstrapFrame, onSkillsFrame, onSkillsResync, SKILL_KEYS } from "./realtime";
import {
  skillImportQueryOptions,
  skillImportRefetchInterval,
  skillQueryKeys,
  textLineCounts,
} from "./skills-queries";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * 07.27-33 Task 2 (D-60; UI-SPEC R20): a frame on the person's `user:` topic refreshes only the Skills views it names.
 * Frames carry ids only; the handlers read nothing else and only invalidate. realtime.tsx writes the keys as literals;
 * this test holds them to `skillQueryKeys`.
 */

const A = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000a1";
const B = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000a2";
const R = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b1";
const R2 = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b2";
const I = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000c1";
const I2 = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000c2";
const ME = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000d1";

let seq = 0;
const ev = (type: string, data: unknown): TopicFrame =>
  ({ op: "ev", topic: `user:${ME}`, seq: ++seq, type, data }) as TopicFrame;

const k = skillQueryKeys;

/** A real client seeded with two skills, two reviews and two imports (and keys outside Skills). */
function seeded() {
  const qc = new QueryClient();
  for (const key of [
    k.list("mine", ""),
    k.list("explore", "pdf"),
    k.detail(A),
    k.versions(A),
    k.files(A, "working"),
    k.access(A),
    k.detail(B),
    k.versions(B),
    k.review(R),
    k.review(R2),
    k.import(I),
    k.import(I2),
    k.importsToday,
    k.builtin("about-ocw"),
    ["onboarding", A],
    ["unrelated"],
  ]) {
    qc.setQueryData(key, { seeded: true });
  }
  const stale = () =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);
  return { qc, stale };
}

describe("skill.updated, skill_offer.updated, skill_review.updated and skill_import.updated refetch the affected queries; the import page polls every 3 s as a fallback", () => {
  it("skill.updated stales the lists and every key of that skill, not another skill", () => {
    const { qc, stale } = seeded();
    onSkillsFrame(qc, ev(EventTypes.skillUpdated, { skillId: A }));
    expect(stale()).toEqual([
      k.list("mine", ""),
      k.list("explore", "pdf"),
      k.detail(A),
      k.versions(A),
      k.files(A, "working"),
      k.access(A),
    ]);
  });

  it("skill_offer.updated stales the lists and that skill", () => {
    const { qc, stale } = seeded();
    onSkillsFrame(qc, ev(EventTypes.skillOfferUpdated, { skillId: B }));
    expect(stale()).toEqual([k.list("mine", ""), k.list("explore", "pdf"), k.detail(B), k.versions(B)]);
  });

  it("skill_review.updated stales that review and its skill, not another review", () => {
    const { qc, stale } = seeded();
    onSkillsFrame(qc, ev(EventTypes.skillReviewUpdated, { reviewId: R, skillId: A }));
    expect(stale()).toEqual([k.detail(A), k.versions(A), k.files(A, "working"), k.access(A), k.review(R)]);
  });

  it("skill_import.updated stales that import and today's count, not another import", () => {
    const { qc, stale } = seeded();
    onSkillsFrame(qc, ev(EventTypes.skillImportUpdated, { importId: I }));
    expect(stale()).toEqual([k.import(I), k.importsToday]);
  });

  it("a frame with an id that isn't one, or any op but ev, stales nothing", () => {
    const { qc, stale } = seeded();
    onSkillsFrame(qc, ev(EventTypes.skillUpdated, { skillId: "nope" }));
    onSkillsFrame(qc, ev(EventTypes.skillReviewUpdated, { reviewId: R }));
    onSkillsFrame(qc, ev(EventTypes.skillImportUpdated, { importId: 7 }));
    onSkillsFrame(qc, { op: "resync", topic: `user:${ME}` } as unknown as TopicFrame);
    onSkillsFrame(qc, { ...ev(EventTypes.skillUpdated, { skillId: A }), op: "ack" } as unknown as TopicFrame);
    expect(stale()).toEqual([]);
  });

  it("onSkillsResync stales every Skills key and nothing else", () => {
    const { qc, stale } = seeded();
    onSkillsResync(qc);
    const keys = stale();
    expect(keys.length).toBe(14);
    expect(keys.every((key) => key[0] === "skills")).toBe(true);
  });

  it("onBootstrapFrame delegates skill frames", () => {
    const { qc, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.skillImportUpdated, { importId: I2 }));
    expect(stale()).toEqual([k.import(I2), k.importsToday]);
  });

  it("realtime.tsx's literal keys equal skillQueryKeys", () => {
    expect(SKILL_KEYS.all).toEqual(k.all);
    expect(SKILL_KEYS.lists).toEqual(k.lists);
    expect(SKILL_KEYS.skill(A)).toEqual(k.skill(A));
    expect(SKILL_KEYS.review(R)).toEqual(k.review(R));
    expect(SKILL_KEYS.import(I)).toEqual(k.import(I));
    expect(SKILL_KEYS.importsToday).toEqual(k.importsToday);
    // Every key of one skill starts with skill(id), so one invalidation refreshes its page whole.
    for (const key of [
      k.detail(A, 3),
      k.versions(A),
      k.files(A, 2),
      k.file(A, "working", "a.md"),
      k.diff(A, 1, 2),
    ]) {
      expect(key.slice(0, 3)).toEqual(k.skill(A));
    }
    for (const key of [k.usage(A), k.access(A), k.working(A), k.ruleImpact(A, "org")]) {
      expect(key.slice(0, 3)).toEqual(k.skill(A));
    }
  });

  it("the import page polls every 3 s while it uploads or is read", () => {
    expect(skillImportRefetchInterval("uploading")).toBe(3000);
    expect(skillImportRefetchInterval("parsing")).toBe(3000);
    for (const status of ["ready", "applied", "failed", "discarded", "expired", undefined] as const) {
      expect(skillImportRefetchInterval(status)).toBe(false);
    }
    const options = skillImportQueryOptions(I);
    expect(options.queryKey).toEqual(k.import(I));
    expect(options.refetchInterval({ state: { data: { status: "parsing" } as never } })).toBe(3000);
    expect(options.refetchInterval({ state: { data: { status: "ready" } as never } })).toBe(false);
    expect(options.refetchInterval({ state: { data: undefined } })).toBe(false);
  });
});

describe("textLineCounts: the +N −M of a modified file in Save version (UI-SPEC § 2.5)", () => {
  it("counts whole lines: a changed line is one removed and one added", () => {
    expect(textLineCounts("a\nb\n", "a\nb\n")).toEqual({ added: 0, removed: 0 });
    expect(textLineCounts("a\nb\n", "a\nb\nc\n")).toEqual({ added: 1, removed: 0 });
    expect(textLineCounts("a\nb\nc\n", "a\nc\n")).toEqual({ added: 0, removed: 1 });
    expect(textLineCounts("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, removed: 1 });
    expect(textLineCounts("", "x\ny\n")).toEqual({ added: 2, removed: 0 });
  });
});
