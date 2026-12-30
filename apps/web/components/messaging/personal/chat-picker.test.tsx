import { readFileSync } from "node:fs";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { PERSONAL_WA_COPY } from "../personal-copy";
import { type ChatRow, chatsUrl } from "./api";
import {
  afterConflict,
  bulkToggle,
  ChatPickerView,
  ChatRowView,
  debounced,
  diffScope,
  initialChosen,
  listedRows,
  loadBaseline,
  PICK_LIMIT,
  PurgeConfirmBody,
  saveScope,
  scopeStale,
  toggleChat,
  visibleRows,
} from "./chat-picker";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn(), get: vi.fn(), put: vi.fn() } };
});

/**
 * Phase 34 (D-02, UI-SPEC § 3, W3, T-34-14-03/04): the chat picker. Without a DOM the view renders to static markup
 * and the selection, paging, save, purge and conflict rules are driven through the exported pure helpers.
 */
const es = PERSONAL_WA_COPY.es;
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, over: Partial<ChatRow> = {}): ChatRow => ({
  id: id(n),
  name: `Chat ${n}`,
  group: n % 2 === 0,
  lastAt: null,
  allowed: false,
  suggested: false,
  hasMessages: false,
  ...over,
});
const rows = (from: number, count: number, over: Partial<ChatRow> = {}) =>
  Array.from({ length: count }, (_, i) => row(from + i, over));
const view = (over: Partial<Parameters<typeof ChatPickerView>[0]> = {}) =>
  render(
    <ChatPickerView
      language="es"
      rows={rows(1, 50)}
      chosen={new Set()}
      suggested={new Set()}
      total={1204}
      filter="all"
      query=""
      loading={false}
      failed={false}
      hasMore
      changed={false}
      conflict={false}
      saving={false}
      now={Date.parse("2026-12-28T12:00:00.000Z")}
      onQuery={() => {}}
      onFilter={() => {}}
      onToggle={() => {}}
      onBulk={() => {}}
      onLoadMore={() => {}}
      onRetry={() => {}}
      onReview={() => {}}
      onSave={() => {}}
      onDiscard={() => {}}
      {...over}
    />,
  );

beforeEach(() => {
  vi.mocked(api.put).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("listing", () => {
  it("shows 50 rows, the count of the total and Load more; the next page asks for the cursor", () => {
    const html = view();
    expect(html.match(/type="checkbox"/g)?.length).toBe(50);
    expect(html).toContain(`Mostrando 50 de ${(1204).toLocaleString("es")}`);
    expect(html).toContain(es["picker.loadMore"]);
    expect(chatsUrl({ filter: "all", cursor: "c2" })).toBe("/api/v1/me/whatsapp/chats?filter=all&cursor=c2");
    expect(chatsUrl({ q: " equipo ", filter: "groups" })).toBe(
      "/api/v1/me/whatsapp/chats?q=equipo&filter=groups",
    );
  });

  it("debounces the search by 250 ms", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounced(fn, 250);
    d.call("e");
    d.call("eq");
    vi.advanceTimersByTime(249);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledExactlyOnceWith("eq");
    const html = view({ query: "eq" });
    expect(html).toContain('type="search"');
    expect(html).toContain(`aria-label="${es["picker.search"]}"`);
  });

  it("has four filters as aria-pressed buttons with exactly one pressed", () => {
    const html = view({ filter: "groups" });
    expect(html.match(/aria-pressed="(true|false)"/g)?.length).toBe(4);
    expect(html.match(/aria-pressed="true"/g)?.length).toBe(1);
    expect(html).toMatch(new RegExp(`aria-pressed="true"[^>]*>${es["picker.filterGroups"]}`));
  });

  it("shows the empty, no-match and error states", () => {
    expect(view({ rows: [], total: 0, hasMore: false })).toContain(es["picker.emptyHeading"]);
    const none = view({ rows: [], total: 0, hasMore: false, query: "zz" });
    expect(none).toContain("Ningún chat coincide con «zz».");
    expect(none).toContain(es["picker.clearSearch"]);
    const failed = view({ rows: [], failed: true, hasMore: false });
    expect(failed).toContain(es["picker.loadError"]);
    expect(failed).toContain('role="alert"');
  });

  it("says when WhatsApp sent no history, instead of promising chats that will not come", () => {
    const missing = view({ rows: [], total: 0, hasMore: false, historyMissing: true });
    expect(missing).toContain(es["picker.noHistoryHeading"]);
    expect(missing).toContain(es["picker.noHistoryBody"]);
    // ADR-0190: names come on their own; a new link is only something that may bring earlier messages.
    for (const body of [es["picker.noHistoryBody"], PERSONAL_WA_COPY.en["picker.noHistoryBody"]]) {
      expect(body).not.toMatch(/^(Disconnect|Desconecta)/u);
      expect(body).toMatch(/may bring|puede traerlos/u);
      expect(body).toMatch(/don't need to unlink|no hace falta desvincular/u);
    }
    expect(missing).not.toContain(es["picker.emptyBody"]);
  });

  it("lists no row until the saved chats are read, so a saved chat never shows unticked and no early tick is lost", () => {
    // The server's page (one request) usually lands before the baseline (the status, then every saved chat).
    const page = [row(1, { allowed: true, hasMessages: true }), row(2, { allowed: true }), row(3)];
    const known = new Map(page.map((r) => [r.id, r]));
    expect(listedRows(false, "all", "", page, known, new Set())).toEqual([]);
    expect(listedRows(false, "chosen", "", page, known, new Set([id(1)]))).toEqual([]);
    // In that state the list is the spinner, not the empty state.
    const waiting = view({ rows: [], loading: true, hasMore: false });
    expect(waiting).toContain('role="status"');
    expect(waiting).not.toContain(es["picker.emptyHeading"]);
    // Once the baseline is read, the rows are the usual ones, with the saved chats ticked.
    const ready = listedRows(true, "all", "", page, known, new Set([id(1), id(2)]));
    expect(ready).toEqual(page);
    expect(listedRows(true, "chosen", "", page, known, new Set([id(2)]))).toEqual([page[1]]);
  });
});

describe("suggestions and saving", () => {
  it("preselects suggested chats with the chip; Save is disabled until something changed", () => {
    const base = [row(1, { allowed: true }), row(2, { suggested: true }), row(3)];
    const { baseline, chosen } = initialChosen(base, [id(3)]);
    expect([...baseline]).toEqual([id(1)]);
    expect(new Set(chosen)).toEqual(new Set([id(1), id(2), id(3)]));
    const html = view({
      rows: [row(2, { suggested: true }), row(3)],
      chosen,
      suggested: new Set([id(3)]),
      filter: "chosen",
    });
    expect(html.match(new RegExp(es["picker.suggested"], "g"))?.length).toBe(2);
    expect(html).toContain("Guardar (3)");
    expect(view({ changed: false })).toMatch(/<button[^>]* disabled=""[^>]*>Guardar \(0\)/);
    expect(view({ changed: true, chosen: new Set([id(1)]) })).not.toMatch(
      /<button[^>]* disabled=""[^>]*>Guardar/,
    );
    // The chosen filter lists what is chosen now, from the rows already known, searched by name.
    const known = new Map([row(1), row(2), row(3, { name: "Equipo" })].map((r) => [r.id, r]));
    expect(visibleRows("chosen", "equi", [], known, new Set([id(2), id(3)])).map((r) => r.id)).toEqual([
      id(3),
    ]);
  });

  it("caps the selection at 500: unchecked boxes are disabled and the limit line shows", () => {
    const full = new Set(rows(1, PICK_LIMIT).map((r) => r.id));
    expect(toggleChat(full, id(9999))).toBe(full);
    expect(toggleChat(full, id(1)).size).toBe(PICK_LIMIT - 1);
    const html = view({ rows: [row(1), row(9999)], chosen: full });
    expect(html).toContain(es["picker.limit"]);
    expect(html.match(/<input[^>]* disabled=""/g)?.length).toBe(1);
  });

  it("the bulk link toggles only the loaded visible rows, within the cap", () => {
    const visible = rows(1, 3).map((r) => r.id);
    const on = bulkToggle(new Set([id(50)]), visible);
    expect(on).toEqual(new Set([id(50), ...visible]));
    expect(bulkToggle(on, visible)).toEqual(new Set([id(50)]));
    const nearly = new Set(rows(100, PICK_LIMIT - 1).map((r) => r.id));
    expect(bulkToggle(nearly, visible).size).toBe(PICK_LIMIT);
    expect(view({ rows: rows(1, 3) })).toContain("Elegir los 3 visibles");
    expect(view({ rows: rows(1, 3), chosen: new Set(visible) })).toContain("Quitar los 3 visibles");
    expect(view({ chosen: new Set([id(1), id(2)]) })).toMatch(/aria-live="polite"[^>]*>2 elegidos/);
  });

  it("asks before removing chats that hold messages, with Keep focused, and saves only on Remove", async () => {
    const put = vi.mocked(api.put);
    const known = new Map(
      [row(1, { allowed: true, hasMessages: true }), row(2, { allowed: true })].map((r) => [r.id, r]),
    );
    const baseline = new Set([id(1), id(2)]);
    const chosen = new Set([id(2)]);
    expect(diffScope(baseline, chosen)).toEqual({ added: [], removed: [id(1)] });
    const send = (body: unknown) =>
      api.put("/api/v1/me/whatsapp/scope", { body }).then(
        (data) => ({ ok: true as const, data }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    put.mockResolvedValueOnce({ removedWithMessages: 1 });
    const keep = vi.fn(async () => false);
    expect(await saveScope({ baseline, chosen, known, revision: 4 }, send, keep)).toBe("kept");
    expect(keep).toHaveBeenCalledWith(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[1]?.body).toMatchObject({ dryRun: true, expectedRevision: 4, mode: "chosen" });

    put.mockResolvedValueOnce({ removedWithMessages: 1 }).mockResolvedValueOnce(null);
    expect(await saveScope({ baseline, chosen, known, revision: 4 }, send, async () => true)).toBe("saved");
    expect(put.mock.calls.at(-1)?.[1]?.body).toEqual({ expectedRevision: 4, mode: "chosen", chats: [id(2)] });

    const confirm = render(
      <PurgeConfirmBody language="es" count={1} onKeep={() => {}} onRemove={() => {}} />,
    );
    expect(confirm).toContain("¿Quitar 1 chats?");
    expect(confirm).toContain(es["picker.removeBody"]);
    expect(confirm.indexOf(es["picker.keep"])).toBeLessThan(confirm.indexOf(es["picker.removeAction"]));
    expect(confirm).toMatch(/data-initial-focus="true"[^>]*>[^<]*Mantener chats/);
  });

  it("saves at once when no removed chat holds messages, and a 409 keeps the ticks that still exist", async () => {
    const put = vi.mocked(api.put);
    const known = new Map([row(1, { allowed: true }), row(2)].map((r) => [r.id, r]));
    const send = (body: unknown) =>
      api.put("/api/v1/me/whatsapp/scope", { body }).then(
        (data) => ({ ok: true as const, data }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const never = vi.fn(async () => true);
    put.mockResolvedValueOnce(null);
    expect(
      await saveScope(
        { baseline: new Set([id(1)]), chosen: new Set([id(2)]), known, revision: 4 },
        send,
        never,
      ),
    ).toBe("saved");
    expect(never).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(
      await saveScope(
        { baseline: new Set([id(1)]), chosen: new Set([id(1)]), known, revision: 4 },
        send,
        never,
      ),
    ).toBe("unchanged");
    put.mockRejectedValueOnce(new ApiRequestError(409, "changed", "x"));
    expect(
      await saveScope(
        { baseline: new Set([id(1)]), chosen: new Set([id(2)]), known, revision: 4 },
        send,
        never,
      ),
    ).toBe("changed");
    // Reviewed: the new baseline from the server, plus the member's additions that still exist, minus their removals.
    const merged = afterConflict(
      new Set([id(1)]),
      new Set([id(2), id(3)]),
      new Set([id(1), id(4)]),
      new Set([id(2), id(4)]),
    );
    expect(merged).toEqual(new Set([id(4), id(2)]));
    const html = view({ conflict: true });
    expect(html).toContain(es["picker.changed"]);
    expect(html).toContain(es["picker.review"]);
  });
});

describe("names", () => {
  it("renders chat names as untrusted text and truncates a 40-character name without scrolling", () => {
    const src = readFileSync(new URL("chat-picker.tsx", new URL(".", import.meta.url)), "utf8");
    expect(src).toContain("untrustedNodes");
    expect(src).not.toContain("dangerouslySetInnerHTML");
    const name = `<b>${"x".repeat(33)}</b>`;
    const html = render(
      <ChatRowView
        language="es"
        row={row(1, { name, group: true, lastAt: "2026-12-28T10:00:00.000Z" })}
        checked={false}
        disabled={false}
        suggested={false}
        now={Date.parse("2026-12-28T12:00:00.000Z")}
        onToggle={() => {}}
      />,
    );
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain("truncate");
    expect(html).toContain("min-w-0");
    expect(html).toContain("min-h-11");
    expect(html).toContain("Grupo · hace 2 h");
  });
});

describe("security: stale scope and hidden grants", () => {
  it("captures the revision before the baseline and saves at that revision, never a later poll's", async () => {
    const order: string[] = [];
    const base = await loadBaseline([], {
      readRevision: async () => {
        order.push("status");
        return 7;
      },
      readPage: async (filter) => {
        order.push(filter);
        return { chats: [row(1, { allowed: true })], nextCursor: null, total: 1 };
      },
    });
    expect(order).toEqual(["status", "chosen"]);
    expect(base.revision).toBe(7);
    expect([...base.baseline]).toEqual([id(1)]);
    // A live revision that moved past the baseline's is a conflict: Save waits for a review.
    expect(scopeStale(8, base.revision)).toBe(true);
    expect(scopeStale(7, base.revision)).toBe(false);
    expect(scopeStale(null, base.revision)).toBe(false);
    expect(view({ changed: true, conflict: true, chosen: new Set([id(1)]) })).toMatch(
      /<button[^>]* disabled=""[^>]*>Guardar/,
    );
  });

  it("never ticks or saves a suggested id the server never returns", async () => {
    const ghost = id(999);
    const pages: Record<string, ChatRow[]> = { chosen: [row(1, { allowed: true })], all: [row(2), row(3)] };
    const base = await loadBaseline([ghost, id(3)], {
      readRevision: async () => 4,
      readPage: async (filter) => ({ chats: pages[filter] ?? [], nextCursor: null, total: 0 }),
    });
    expect(base.chosen.has(ghost)).toBe(false);
    expect(base.chosen.has(id(3))).toBe(true);
    expect(base.rows.map((r) => r.id)).toContain(id(3));
    expect(base.rows.map((r) => r.id)).not.toContain(ghost);
    expect(initialChosen([row(1)], [ghost]).chosen.has(ghost)).toBe(false);
    // Even an id that reached the selection some other way is not sent unless the member can see its row.
    const put = vi.mocked(api.put);
    put.mockResolvedValueOnce(null);
    const known = new Map(base.rows.map((r) => [r.id, r]));
    const send = (body: unknown) =>
      api.put("/api/v1/me/whatsapp/scope", { body }).then(
        (data) => ({ ok: true as const, data }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const chosen = new Set([...base.chosen, ghost]);
    expect(
      await saveScope(
        { baseline: base.baseline, chosen, known, revision: base.revision },
        send,
        async () => true,
      ),
    ).toBe("saved");
    const body = put.mock.calls.at(-1)?.[1]?.body as { chats: string[]; expectedRevision: number };
    expect(body.chats).not.toContain(ghost);
    expect(body.chats.sort()).toEqual([id(1), id(3)].sort());
    expect(body.expectedRevision).toBe(4);
    // Only the ghost differs: nothing visible changed, so nothing is sent.
    put.mockClear();
    expect(
      await saveScope(
        { baseline: base.baseline, chosen: new Set([id(1), ghost]), known, revision: 4 },
        send,
        async () => true,
      ),
    ).toBe("unchanged");
    expect(put).not.toHaveBeenCalled();
  });
});
