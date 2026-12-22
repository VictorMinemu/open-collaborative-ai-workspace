import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  type ComposerDraftStore,
  createComposerDraftStore,
  DRAFT_MAX_AGE_MS,
  DRAFT_MAX_CHARS,
  DRAFT_MAX_ENTRIES,
  type DraftStorage,
  draftScopeKey,
  draftStorageKey,
  useSessionDraft,
} from "./work-composer-drafts";

function scopeOf(organization: string, user: string): string {
  const key = draftScopeKey({ organization: { id: organization }, user: { id: user } });
  if (!key) throw new Error("no scope");
  return key;
}
const ALICE = scopeOf("org-1", "user-a");
const BOB = scopeOf("org-1", "user-b");
const ALICE_ORG2 = scopeOf("org-2", "user-a");

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

function setup(now = Date.parse("2026-12-21T10:00:00Z")) {
  const storage = memoryStorage();
  const clock = { now };
  const make = () =>
    createComposerDraftStore({ storage: () => storage, clock: () => clock.now, persistDelayMs: 0 });
  return { storage, clock, store: make(), make };
}

/** A stand-in for the session composer: its text starts from the session's draft, as the real one does. */
function Box({
  scope,
  sessionId,
  store,
}: {
  scope: string | null;
  sessionId: string;
  store: ComposerDraftStore;
}) {
  const [text] = useSessionDraft(scope, sessionId, { current: null }, store);
  return <textarea data-session={sessionId} value={text} readOnly />;
}

describe("Work Zone composer drafts", () => {
  it("keeps the text of session A while session B is open, and gives it back on return", () => {
    const { store } = setup();
    // Typing in A, then switching (A's composer unmounts, B's mounts).
    store.write(ALICE, "session-a", "Refactor the login form", [7, 7]);
    expect(renderToStaticMarkup(<Box scope={ALICE} sessionId="session-b" store={store} />)).not.toContain(
      "Refactor",
    );
    store.write(ALICE, "session-b", "Other session's text", null);
    // Back to A: its composer opens with A's text and caret, never B's.
    const back = renderToStaticMarkup(<Box scope={ALICE} sessionId="session-a" store={store} />);
    expect(back).toContain("Refactor the login form");
    expect(back).not.toContain("Other session");
    expect(store.read(ALICE, "session-a")?.selection).toEqual([7, 7]);
  });

  it("forgets the draft once it is sent (the composer clears to an empty text)", () => {
    const { store, storage } = setup();
    store.write(ALICE, "session-a", "Run the tests", null);
    store.write(ALICE, "session-a", "", null);
    expect(store.read(ALICE, "session-a")).toBeNull();
    expect(renderToStaticMarkup(<Box scope={ALICE} sessionId="session-a" store={store} />)).not.toContain(
      "Run the tests",
    );
    expect(storage.getItem(draftStorageKey(ALICE)) ?? "{}").not.toContain("Run the tests");
  });

  it("keeps drafts apart per person and per organization in the same browser", () => {
    const { store, storage, make } = setup();
    store.write(ALICE, "session-a", "Alice's draft", null);
    expect(store.read(BOB, "session-a")).toBeNull();
    expect(store.read(ALICE_ORG2, "session-a")).toBeNull();
    // Even after a reload, another account's key never holds it.
    const reloaded = make();
    expect(reloaded.read(BOB, "session-a")).toBeNull();
    expect(reloaded.read(ALICE_ORG2, "session-a")).toBeNull();
    expect(storage.getItem(draftStorageKey(BOB))).toBeNull();
    expect(renderToStaticMarkup(<Box scope={BOB} sessionId="session-a" store={reloaded} />)).not.toContain(
      "Alice",
    );
  });

  it("survives a reload of the app (written to this browser's storage only)", () => {
    const { store, make } = setup();
    store.write(ALICE, "session-a", "Half-written prompt", [4, 12]);
    const reloaded = make();
    expect(reloaded.read(ALICE, "session-a")).toMatchObject({
      text: "Half-written prompt",
      selection: [4, 12],
    });
  });

  it("does not read or write without a signed-in scope", () => {
    expect(draftScopeKey(null)).toBeNull();
    const { store, storage } = setup();
    expect(renderToStaticMarkup(<Box scope={null} sessionId="session-a" store={store} />)).toContain(
      "></textarea>",
    );
    expect(storage.data.size).toBe(0);
  });

  it("drops drafts not touched for the maximum age and keeps only the most recent ones", () => {
    const { store, clock, make, storage } = setup();
    store.write(ALICE, "old", "stale", null);
    clock.now += DRAFT_MAX_AGE_MS + 1;
    store.write(ALICE, "fresh", "recent", null);
    expect(store.read(ALICE, "old")).toBeNull();
    for (let i = 0; i < DRAFT_MAX_ENTRIES + 5; i++) {
      clock.now += 1000;
      store.write(ALICE, `s-${i}`, `draft ${i}`, null);
    }
    const reloaded = make();
    expect(reloaded.read(ALICE, "s-0")).toBeNull();
    expect(reloaded.read(ALICE, `s-${DRAFT_MAX_ENTRIES + 4}`)?.text).toBe(`draft ${DRAFT_MAX_ENTRIES + 4}`);
    expect(Object.keys(JSON.parse(storage.getItem(draftStorageKey(ALICE)) ?? "{}"))).toHaveLength(
      DRAFT_MAX_ENTRIES,
    );
  });

  it("never writes a draft holding a secret or an oversized draft to storage, but keeps it for this page", () => {
    const { store, storage, make } = setup();
    const secret = "use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA for the call";
    store.write(ALICE, "session-a", secret, null);
    expect(store.read(ALICE, "session-a")?.text).toBe(secret);
    expect(storage.getItem(draftStorageKey(ALICE)) ?? "").not.toContain("sk-ant");
    expect(make().read(ALICE, "session-a")).toBeNull();
    const huge = "x".repeat(DRAFT_MAX_CHARS + 1);
    store.write(ALICE, "session-b", huge, null);
    expect(store.read(ALICE, "session-b")?.text).toBe(huge);
    expect(make().read(ALICE, "session-b")).toBeNull();
  });

  it("reads corrupt or foreign storage as empty and survives a storage that throws", () => {
    const { storage, make } = setup();
    storage.setItem(draftStorageKey(ALICE), "{not json");
    expect(make().read(ALICE, "session-a")).toBeNull();
    storage.setItem(
      draftStorageKey(ALICE),
      JSON.stringify({
        a: { text: 5, at: 1 },
        b: "x",
        c: { text: "ok", at: Date.parse("2026-12-21T09:00:00Z") },
      }),
    );
    const store = make();
    expect(store.read(ALICE, "a")).toBeNull();
    expect(store.read(ALICE, "c")?.text).toBe("ok");
    const throwing = createComposerDraftStore({
      storage: () => ({
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("quota");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      }),
      persistDelayMs: 0,
    });
    throwing.write(ALICE, "session-a", "still here", null);
    expect(throwing.read(ALICE, "session-a")?.text).toBe("still here");
  });

  it("merges with drafts another tab wrote instead of overwriting them", () => {
    const { store, make } = setup();
    const other = make();
    other.write(ALICE, "session-x", "from tab 2", null);
    store.write(ALICE, "session-a", "from tab 1", null);
    const reloaded = make();
    expect(reloaded.read(ALICE, "session-x")?.text).toBe("from tab 2");
    expect(reloaded.read(ALICE, "session-a")?.text).toBe("from tab 1");
  });

  it("batches storage writes while typing and flushes them on demand", () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const setItem = vi.spyOn(storage, "setItem");
      const store = createComposerDraftStore({ storage: () => storage, persistDelayMs: 300 });
      for (const t of ["R", "Ru", "Run"]) store.write(ALICE, "session-a", t, null);
      expect(setItem).not.toHaveBeenCalled();
      expect(store.read(ALICE, "session-a")?.text).toBe("Run");
      vi.advanceTimersByTime(300);
      expect(setItem).toHaveBeenCalledTimes(1);
      store.write(ALICE, "session-a", "Run it", null);
      store.flush();
      expect(setItem).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is wired into the Work Zone session composer, which never sends drafts anywhere", () => {
    const source = readFileSync(
      join(import.meta.dirname, "..", "components", "work-zone", "composer.tsx"),
      "utf8",
    );
    expect(source).toContain("useSessionDraft(");
    expect(source).not.toMatch(/const \[text, updateText\] = useState\(/);
    const lib = readFileSync(join(import.meta.dirname, "work-composer-drafts.ts"), "utf8");
    expect(lib).not.toMatch(/\bapi\.|fetch\(|@\/lib\/api/);
  });
});
