import type { PersonalLinkView, PersonalWhatsAppStatus, WhatsAppCardView } from "@ocw/contracts";
import { renderToStaticMarkup as render } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { api } from "@/lib/api";
import { PERSONAL_WA_COPY } from "../personal-copy";
import {
  cardLanguageOf,
  choosingView,
  declineWhatsAppCard,
  initialLinkCard,
  LinkCardOverlays,
  linkCardReducer,
  linkRequestOf,
  shownCardState,
  startLink,
  WhatsAppLinkCardView,
  whatsappCardPill,
} from "./link-card";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn(), get: vi.fn() } };
});
// The overlays are plan 14's components: here they only say they were mounted, and with what.
vi.mock("./link-flow", () => ({
  LinkFlow: ({ language }: { language: string }) => <div data-mounted="link-flow" data-language={language} />,
}));
vi.mock("./chat-picker", () => ({
  ChatPicker: ({ suggested }: { suggested?: readonly string[] }) => (
    <div data-mounted="chat-picker" data-suggested={(suggested ?? []).join(",")} />
  ),
}));

/**
 * Phase 34 (D-05, D-06, UI-SPEC § 1, W1, W4, T-34-18-03): the platform `whatsapp` card. Without a DOM the states render
 * through the static view, the connect press through `startLink` and the reducer, the decline through its one route.
 */
const es = PERSONAL_WA_COPY.es;
const en = PERSONAL_WA_COPY.en;
const post = vi.mocked(api.post);
const MESSAGE_ID = "01a11635-d6e7-7c87-9f17-b6b1dc048941";
const AGENT_ID = "01a11635-d6e7-7c87-9f17-b6b1dc048900";
const SUGGESTED = ["10000000-0000-4000-8000-000000000011", "10000000-0000-4000-8000-000000000012"];

const link = (over: Partial<PersonalLinkView> = {}): PersonalLinkView => ({
  id: "10000000-0000-4000-8000-000000000001",
  status: "connected",
  attention: null,
  masked: "•••• 123",
  lastSyncAt: null,
  scope: "chosen",
  suggest: false,
  historyDays: 14,
  retentionDays: 14,
  allowSend: false,
  sendByWords: false,
  chosenCount: 0,
  historyState: "idle",
  revision: 3,
  settingsRevision: 1,
  ...over,
});
const status = (l: PersonalLinkView | null, over: Partial<PersonalWhatsAppStatus> = {}) => ({
  enabled: true,
  allowed: true,
  available: true,
  link: l,
  ...over,
});

function card(
  state: ReturnType<typeof shownCardState>,
  over: Partial<Parameters<typeof WhatsAppLinkCardView>[0]> = {},
) {
  return render(
    <WhatsAppLinkCardView
      state={state}
      language="es"
      scope="chosen"
      onScope={() => {}}
      busy={false}
      link={null}
      history={undefined}
      choosing={{ waiting: false, fallback: false }}
      settingsHref={`/agent/${AGENT_ID}/whatsapp`}
      onConnect={() => {}}
      onDecline={() => {}}
      onReopen={() => {}}
      onChoose={() => {}}
      {...over}
    />,
  );
}
const buttons = (html: string) =>
  [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    (m[1] ?? "").replace(/<[^>]+>/g, "").trim(),
  );
const text = (html: string) => html.replace(/<[^>]+>/g, " ");

beforeEach(() => {
  post.mockReset();
});

describe("the offer (UI-SPEC § 1.2, W1)", () => {
  it("renders the static band, the title, the lead, what Alter will see, the scope, the risk box and two actions", () => {
    const html = card("offer");
    expect(html).toContain('data-testid="whatsapp-link-card"');
    expect(html).toContain('data-state="offer"');
    expect(html).toMatch(/data-variant="band" data-motion="off" aria-hidden="true"/);
    expect(html).toContain("ocw-fog-orb");
    expect(html).toContain(es["card.title"]);
    expect(html).toContain(es["card.lead"]);
    expect(html).toContain(es["card.seeLabel"]);
    expect(html).toContain(es["card.see1"]);
    expect(html).toContain('Hasta <span class="tabular-nums">14</span> días');
    expect(html).toContain(es["card.see3"]);
    expect(html).toMatch(/<fieldset[\s\S]*<legend[^>]*>¿Qué chats\?<\/legend>/);
    expect(html.match(/type="radio"/g)?.length).toBe(4);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="chosen"/);
    expect(html.match(/checked=""/g)?.length).toBe(1);
    expect(html).toContain(es["card.scopeChosen"]);
    expect(html).toContain(es["card.scopeWorkHint"]);
    expect(html).toContain(es["risk.unofficial"]);
    expect(html).toContain(es["risk.privacy"]);
    // ADR-0190: before linking, the person reads that unchosen chats' messages wait only in memory, unsaved.
    expect(es["risk.privacy"]).toMatch(/solo en la memoria de la conexión, sin guardarse/u);
    expect(buttons(html)).toEqual([es["card.notNow"], es["card.cta"]]);
    // The risk box sits directly above the footer (W1).
    expect(html.indexOf(es["risk.privacy"])).toBeLessThan(html.indexOf(es["card.notNow"]));
  });

  it("speaks English when the card does", () => {
    const html = card("offer", { language: "en" });
    expect(html).toContain(en["card.title"]);
    expect(html).toContain(en["card.cta"]);
    expect(html).toContain(en["risk.unofficial"]);
  });

  it("links every hint to its radio and keeps the decoration out of the accessible tree", () => {
    const html = card("offer");
    const described = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1]);
    expect(described).toHaveLength(4);
    for (const id of described) expect(html).toContain(`id="${id}"`);
  });

  it("posts the link request with the chosen scope and the risk acknowledgement, then opens the flow", async () => {
    expect(linkRequestOf("chosen")).toEqual({ scope: "chosen", riskAcknowledged: true });
    expect(linkRequestOf("work")).toEqual({ scope: "chosen", suggest: true, riskAcknowledged: true });
    expect(linkRequestOf("all")).toEqual({ scope: "all", riskAcknowledged: true });
    expect(linkRequestOf("none")).toEqual({ scope: "none", riskAcknowledged: true });
    const run = vi.fn(async () => ({ ok: true as const, data: status(null) }));
    expect(await startLink(run, "work")).toBe(true);
    expect(run).toHaveBeenCalledWith({ scope: "chosen", suggest: true, riskAcknowledged: true });
    const failed = vi.fn(async () => ({ ok: false as const, error: new Error("x") }));
    expect(await startLink(failed, "chosen")).toBe(false);
    const opened = linkCardReducer(initialLinkCard, { type: "started" });
    expect(opened).toMatchObject({ started: true, flow: true });
    const html = render(
      <LinkCardOverlays
        local={opened}
        language="es"
        suggested={[]}
        onLinked={() => {}}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain('data-mounted="link-flow"');
    expect(html).not.toContain('data-mounted="chat-picker"');
  });

  it("declines through the card's own route with one body", async () => {
    post.mockResolvedValueOnce("declined");
    expect(await declineWhatsAppCard(MESSAGE_ID)).toBe("declined");
    const { schema } = (post.mock.calls[0]?.[1] ?? {}) as { schema: { parse: (d: unknown) => unknown } };
    expect(schema.parse({ state: "declined" })).toBe("declined");
    expect(() => schema.parse({ state: "linked" })).toThrow();
    expect(post).toHaveBeenCalledTimes(1);
    const [path, options] = post.mock.calls[0] ?? [];
    expect(path).toBe(`/api/v1/cards/${MESSAGE_ID}/whatsapp`);
    expect((options as { body: unknown }).body).toEqual({ action: "decline" });
  });
});

describe("the live states (UI-SPEC § 1.3)", () => {
  it("linking offers Open again, and closing the flow keeps the card linking", () => {
    const closed = linkCardReducer(linkCardReducer(initialLinkCard, { type: "started" }), { type: "closed" });
    expect(closed).toMatchObject({ started: true, flow: false });
    const view: WhatsAppCardView = { state: "offer" };
    expect(shownCardState(view, status(link({ status: "pairing" })), closed)).toBe("linking");
    const html = card("linking");
    expect(html).toContain('data-state="linking"');
    expect(html).toContain(es["card.linking"]);
    expect(buttons(html)).toEqual([es["card.reopen"]]);
    expect(html).not.toContain('data-variant="band"');
    expect(linkCardReducer(closed, { type: "reopen" })).toMatchObject({ flow: true });
  });

  it("choosing shows the masked last three, Choose chats, the waiting line and the 60 s fallback", () => {
    const l = link();
    expect(shownCardState({ state: "offer" }, status(l), initialLinkCard)).toBe("choosing");
    const html = card("choosing", { link: l });
    expect(text(html)).toContain("Vinculado · •••• 123");
    expect(buttons(html)).toEqual([es["card.chooseChats"]]);
    expect(choosingView({ suggest: true, suggested: undefined, waitedOut: false })).toEqual({
      waiting: true,
      fallback: false,
    });
    expect(choosingView({ suggest: true, suggested: undefined, waitedOut: true })).toEqual({
      waiting: false,
      fallback: true,
    });
    expect(choosingView({ suggest: true, suggested: SUGGESTED, waitedOut: false })).toEqual({
      waiting: false,
      fallback: false,
    });
    const waiting = card("choosing", { link: l, choosing: { waiting: true, fallback: false } });
    expect(waiting).toContain(es["card.suggestWaiting"]);
    expect(buttons(waiting)).toEqual([]);
    const fallback = card("choosing", { link: l, choosing: { waiting: false, fallback: true } });
    expect(fallback).toContain(es["card.suggestFailed"]);
    expect(buttons(fallback)).toEqual([es["card.chooseChats"]]);
  });

  it("the card's suggested refs open the picker preselected", () => {
    const picking = linkCardReducer(initialLinkCard, { type: "choose" });
    const html = render(
      <LinkCardOverlays
        local={picking}
        language="es"
        suggested={SUGGESTED}
        onLinked={() => {}}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain(`data-suggested="${SUGGESTED.join(",")}"`);
    expect(html).not.toContain('data-mounted="link-flow"');
  });

  it("syncing, done, history unavailable, declined, failed and off say their lines with their pills", () => {
    const syncing = card("syncing", { link: link({ status: "syncing", chosenCount: 4 }) });
    expect(syncing).toContain('data-state="syncing"');
    expect(text(syncing)).toMatch(/Trayendo hasta\s+14\s+días de\s+4\s+chats…/);
    expect(syncing).toContain("motion-safe:animate-spin");
    expect(buttons(syncing)).toEqual([]);

    const done = card("done", {
      link: link({ chosenCount: 4, historyState: "done" }),
      history: { chats: 4, messages: 120, days: 14 },
    });
    expect(text(done)).toMatch(/WhatsApp vinculado · \s*4\s* chats · \s*14\s* días de historial/);
    expect(done).toContain(`href="/agent/${AGENT_ID}/whatsapp"`);
    expect(done).toContain(es["card.settingsLink"]);
    expect(done).not.toContain(es["card.historyUnavailable"]);
    const noHistory = card("done", { link: link({ chosenCount: 4, historyState: "unavailable" }) });
    expect(noHistory).toContain(es["card.historyUnavailable"]);

    const declined = card("declined");
    expect(declined).toContain(es["card.declined"]);
    expect(buttons(declined)).toEqual([]);
    const failed = card("failed");
    expect(failed).toContain(es["flow.failed"]);
    expect(buttons(failed)).toEqual([es["flow.retry"]]);
    const off = card("off");
    expect(off).toContain(es["card.off"]);
    expect(buttons(off)).toEqual([]);
  });

  it("gives each state the UI-SPEC pill in the card's language", () => {
    expect(whatsappCardPill("offer", "es")).toEqual({ status: "pending", label: "Te toca a ti" });
    expect(whatsappCardPill("choosing", "es")).toEqual({ status: "pending", label: "Te toca a ti" });
    expect(whatsappCardPill("linking", "es")).toEqual({ status: "running", label: "Vinculando" });
    expect(whatsappCardPill("syncing", "en")).toEqual({ status: "running", label: "Syncing" });
    expect(whatsappCardPill("done", "es")).toEqual({ status: "succeeded", label: "Conectado" });
    expect(whatsappCardPill("declined", "es")).toEqual({ status: "cancelled", label: "Ahora no" });
    expect(whatsappCardPill("failed", "es")).toEqual({ status: "failed", label: "No funcionó" });
    expect(whatsappCardPill("off", "en")).toEqual({ status: "cancelled", label: "Turned off" });
  });

  it("derives the shown state from the stored view and the live status", () => {
    const local = initialLinkCard;
    expect(shownCardState({ state: "offer" }, undefined, local)).toBe("offer");
    expect(shownCardState({ state: "offer" }, status(null), local)).toBe("offer");
    expect(shownCardState({ state: "offer" }, status(null, { enabled: false }), local)).toBe("off");
    expect(shownCardState({ state: "declined" }, status(link()), local)).toBe("declined");
    expect(shownCardState({ state: "off" }, status(link()), local)).toBe("off");
    expect(
      shownCardState({ state: "linking" }, status(link({ status: "syncing", chosenCount: 3 })), local),
    ).toBe("syncing");
    expect(
      shownCardState({ state: "choosing" }, status(link({ chosenCount: 3, historyState: "done" })), local),
    ).toBe("done");
    expect(
      shownCardState({ state: "offer" }, status(link({ scope: "none", historyState: "done" })), local),
    ).toBe("done");
    expect(
      shownCardState({ state: "linking" }, status(link({ status: "attention", attention: "lost" })), local),
    ).toBe("failed");
    expect(shownCardState({ state: "failed" }, status(link({ status: "pairing" })), local)).toBe("failed");
  });

  it("reads its language from the stored summary the API wrote in it", () => {
    expect(cardLanguageOf("Conectar WhatsApp")).toBe("es");
    expect(cardLanguageOf("Connect WhatsApp")).toBe("en");
    expect(cardLanguageOf("anything else")).toBe("en");
  });
});

describe("privacy (W4, T-34-18-03)", () => {
  it("never renders a QR element, a JID or a digit run longer than 3, in any state", () => {
    const l = link({ masked: "•••• 274", chosenCount: 4, historyState: "done" });
    for (const state of [
      "offer",
      "linking",
      "choosing",
      "syncing",
      "done",
      "declined",
      "failed",
      "off",
    ] as const) {
      for (const language of ["es", "en"] as const) {
        const html = card(state, { link: l, language, history: { chats: 4, messages: 9, days: 14 } });
        // Ids and hrefs carry uuids and generated ids; the shown words must not.
        const visible = text(html.replace(/\s(id|href|aria-[a-z]+|for|name|value)="[^"]*"/g, ""));
        expect(visible).not.toMatch(/\d{4,}/);
        expect(html).not.toMatch(/<svg[^>]*data-qr|<canvas|qrcode/i);
        expect(html).not.toMatch(/@s\.whatsapp\.net|@lid|@g\.us/);
      }
    }
  });
});
