import type { Tx } from "@ocw/db";
import { describe, expect, it, vi } from "vitest";
import {
  type CardViewKind,
  type CardViewProvider,
  composeCardViews,
  createChatAgentBridge,
} from "../../lib/chat-agent-bridge";

/**
 * Phase 07.26 (D-34): per-viewer views of platform-owned cards, composed in `withCards` (REST) only. `composeCardViews`
 * never touches the database itself: the transaction is an opaque token it forwards to each provider.
 */
const tx = { opaque: "tx" } as unknown as Tx;

const row = (messageId: string, kind: string, platformOwned = true) => ({ messageId, kind, platformOwned });

/** A provider answering `{ state, viewer }` for every id it is asked about, recording its calls. */
function fakeProvider(state = "pending") {
  const calls: Array<{ tx: Tx; ids: string[]; viewerId: string }> = [];
  const provider: CardViewProvider = {
    async viewsOf(t, ids, viewerId) {
      calls.push({ tx: t, ids: [...ids], viewerId });
      return new Map(ids.map((id) => [id, { state, viewer: viewerId }]));
    },
  };
  return { provider, calls };
}

describe("card views (07.26 D-34)", () => {
  it("with no provider registered every card snapshot keeps its 07.25 shape", async () => {
    const rows = [row("m1", "question"), row("m2", "generic"), row("m3", "profile")];
    const views = await composeCardViews(tx, rows, "ana", new Map());
    expect(views.size).toBe(0);
    expect(createChatAgentBridge().cardViews().size).toBe(0);
  });

  it("a provider for kind profile adds its field only to platform-owned cards of that kind, per viewer, and never on realtime frames", async () => {
    const { provider, calls } = fakeProvider();
    const providers = new Map<CardViewKind, CardViewProvider>([["profile", provider]]);
    const rows = [row("m1", "profile"), row("m2", "profile", false), row("m3", "question")];

    const forAna = await composeCardViews(tx, rows, "ana", providers);
    expect([...forAna.keys()]).toEqual(["m1"]);
    expect(forAna.get("m1")).toEqual({ profile: { state: "pending", viewer: "ana" } });
    expect(calls).toEqual([{ tx, ids: ["m1"], viewerId: "ana" }]);

    const forMia = await composeCardViews(tx, rows, "mia", providers);
    expect(forMia.get("m1")).toEqual({ profile: { state: "pending", viewer: "mia" } });
    expect(calls[1]).toEqual({ tx, ids: ["m1"], viewerId: "mia" });

    const realtime = await composeCardViews(tx, rows, null, providers);
    expect(realtime.size).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("a connector_offer provider fills connectorOffer and a connector_setup provider fills connectorSetup", async () => {
    const offer = fakeProvider("offered");
    const setup = fakeProvider("setting_up");
    const providers = new Map<CardViewKind, CardViewProvider>([
      ["connector_offer", offer.provider],
      ["connector_setup", setup.provider],
    ]);
    const rows = [row("m1", "connector_offer"), row("m2", "connector_setup"), row("m3", "connector_offer")];
    const views = await composeCardViews(tx, rows, "ana", providers);
    expect(views.get("m1")).toEqual({ connectorOffer: { state: "offered", viewer: "ana" } });
    expect(views.get("m3")).toEqual({ connectorOffer: { state: "offered", viewer: "ana" } });
    expect(views.get("m2")).toEqual({ connectorSetup: { state: "setting_up", viewer: "ana" } });
    expect(offer.calls).toEqual([{ tx, ids: ["m1", "m3"], viewerId: "ana" }]);
    expect(setup.calls).toEqual([{ tx, ids: ["m2"], viewerId: "ana" }]);
  });

  it("a provider that throws leaves the card without the field and logs no content", async () => {
    const secret = "sk-live-0123456789abcdef the profile says Ana earns 9000";
    const failing: CardViewProvider = {
      async viewsOf() {
        throw new TypeError(secret);
      },
    };
    const ok = fakeProvider("offered");
    const providers = new Map<CardViewKind, CardViewProvider>([
      ["profile", failing],
      ["connector_offer", ok.provider],
    ]);
    const warn = vi.fn();
    const views = await composeCardViews(
      tx,
      [row("m1", "profile"), row("m2", "connector_offer")],
      "ana",
      providers,
      { warn },
    );
    expect(views.has("m1")).toBe(false);
    expect(views.get("m2")).toEqual({ connectorOffer: { state: "offered", viewer: "ana" } });
    expect(warn).toHaveBeenCalledTimes(1);
    const [logged] = warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(Object.keys(logged).sort()).toEqual(["cards", "error", "kind"]);
    expect(logged).toEqual({ kind: "profile", cards: 1, error: "TypeError" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-live");
  });

  it("registering a second provider for the same kind throws", () => {
    const bridge = createChatAgentBridge();
    bridge.registerCardView("profile", fakeProvider().provider);
    expect(() => bridge.registerCardView("profile", fakeProvider().provider)).toThrow();
    expect(bridge.cardViews().size).toBe(1);
  });

  it("registerCardView rejects a kind outside CARD_VIEW_FIELDS", () => {
    const bridge = createChatAgentBridge();
    expect(() => bridge.registerCardView("question" as CardViewKind, fakeProvider().provider)).toThrow();
    expect(() => bridge.registerCardView("__proto__" as CardViewKind, fakeProvider().provider)).toThrow();
    expect(bridge.cardViews().size).toBe(0);
  });
});

it("asks mini app providers only for platform-owned cards and for a named viewer", async () => {
  const views = new Map<CardViewKind, CardViewProvider>();
  for (const [kind, field] of [
    ["mini_app", "miniApp"],
    ["mini_app_draft", "miniAppDraft"],
  ] as const) {
    const viewsOf = vi.fn(async () => new Map([["mine", { appId: "authorized" }]]));
    views.set(kind, { viewsOf });
    const cards = [row("mine", kind), row("forged", kind, false)];
    expect((await composeCardViews(tx, cards, null, views)).size).toBe(0);
    expect(viewsOf).not.toHaveBeenCalled();
    expect((await composeCardViews(tx, cards, "viewer", views)).get("mine")).toEqual({
      [field]: { appId: "authorized" },
    });
    expect(viewsOf).toHaveBeenCalledWith(tx, ["mine"], "viewer");
  }
});
