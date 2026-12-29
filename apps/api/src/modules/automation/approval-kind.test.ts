import { describe, expect, it } from "vitest";
import { draftAction, draftHashTuple } from "./approval-kind";

type Draft = Parameters<typeof draftAction>[0];

/** A draft with every optional part on (follow-up source, routine, watch, a later-phase schedule), so both read it all. */
const SAMPLE = {
  id: "00000000-0000-4000-8000-000000000001",
  agentId: "00000000-0000-4000-8000-000000000002",
  runAsUserId: "00000000-0000-4000-8000-000000000003",
  name: "Feature requests",
  instructions: "Open a chat for each feature request.",
  reminderNote: "Remember the CSV export.",
  actionKind: "agent_turn",
  maxRunsPerDay: 144,
  routineTemplate: "ideas",
  scheduleKind: "cron",
  scheduleCron: "*/10 * * * *",
  timeZone: "Europe/Madrid",
  runOnceAt: "2027-01-05T09:00:00.000Z",
  endsOn: "2027-02-01",
  boardDateField: "due",
  boardDateOffsetDays: 1,
  targetKind: "dm",
  conversationId: "00000000-0000-4000-8000-000000000004",
  threadRootMessageId: "00000000-0000-4000-8000-000000000005",
  watch: { quiet: { from: "22:00", to: "08:00" }, alertsPerDay: 3, summaryAt: "18:00" },
  sourceKind: "personal_whatsapp",
  sourceLanguage: "es",
  growthSuggestionId: "00000000-0000-4000-8000-000000000006",
};
const BINDING = { runId: "00000000-0000-4000-8000-000000000007", digest: "a".repeat(64) };

/** The draft fields `read` touches, recorded through a proxy. */
function fieldsRead(read: (d: Draft) => unknown, sample: Record<string, unknown> = SAMPLE): Set<string> {
  const seen = new Set<string>();
  const proxy = new Proxy(sample, {
    get(target, key, receiver) {
      if (typeof key === "string" && key in target) seen.add(key);
      return Reflect.get(target, key, receiver);
    },
  });
  read(proxy as unknown as Draft);
  return seen;
}

/**
 * The fields `hashInput` binds that are the proposal's identity, not what it does (ADR-0150): including them would make
 * every repeat of the same proposal a different action, so the agent would ask again instead of the waiting card closing.
 */
const IDENTITY = new Set([
  // The draft's own row id (also the approval's resourceId): every proposal has a new one.
  "id",
  // A memory-growth suggestion binds its review run; such a proposal is never anybody's twin (sameAction answers with
  // the request's own id before it reads the draft's action).
  "growthSuggestionId",
]);

describe("automation.create sameAction (ADR-0150)", () => {
  it("compares every field the action hash binds, except the proposal's identity", () => {
    const hashed = fieldsRead((d) => draftHashTuple(d, BINDING));
    const action = fieldsRead(draftAction);
    expect([...hashed].filter((f) => !IDENTITY.has(f)).sort()).toEqual([...action].sort());
    for (const f of IDENTITY) expect(action.has(f), f).toBe(false);
  });

  it("two follow-ups that differ only in their source or their card's language are two actions", () => {
    const key = (over: Record<string, unknown>) =>
      JSON.stringify(draftAction({ ...SAMPLE, ...over } as Draft));
    expect(key({ sourceLanguage: "en" })).not.toBe(key({}));
    expect(key({ sourceKind: null, sourceLanguage: null })).not.toBe(key({}));
    // The same action proposed again (a new draft, a new suggestion) is the same.
    expect(key({ id: "00000000-0000-4000-8000-0000000000aa", growthSuggestionId: null })).toBe(key({}));
  });
});
