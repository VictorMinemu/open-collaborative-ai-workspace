import type { PersonalLinkView, PersonalWhatsAppStatus } from "@ocw/contracts";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PERSONAL_WA_COPY } from "../personal-copy";
import {
  DAY_OPTIONS,
  historyPlan,
  lastThree,
  pagePill,
  pageState,
  scopeChoice,
  scopePurge,
  scopeRequest,
  WhatsAppConfirmBody,
  WhatsAppPageView,
} from "./whatsapp-page";

/**
 * Phase 34 (D-02, D-03, UI-SPEC § 4, W1, W3, T-34-17-01): the member's WhatsApp page. Without a DOM the page renders
 * to static markup for each status, and the decisions that open a confirm (narrowing the scope, shortening retention,
 * Disconnect) run through the exported helpers and the confirm body.
 */
const es = PERSONAL_WA_COPY.es;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const link = (over: Partial<PersonalLinkView> = {}): PersonalLinkView => ({
  id: "10000000-0000-4000-8000-000000000001",
  status: "connected",
  attention: null,
  masked: "•••• 123",
  lastSyncAt: "2026-12-28T11:58:00.000Z",
  scope: "chosen",
  suggest: false,
  historyDays: 14,
  retentionDays: 14,
  allowSend: false,
  sendByWords: false,
  chosenCount: 12,
  historyState: "done",
  revision: 3,
  settingsRevision: 5,
  ...over,
});
const status = (over: Partial<PersonalWhatsAppStatus> = {}): PersonalWhatsAppStatus => ({
  enabled: true,
  allowed: true,
  available: true,
  link: link(),
  ...over,
});
const view = (over: Partial<Parameters<typeof WhatsAppPageView>[0]> = {}) =>
  render(
    <WhatsAppPageView
      language="es"
      status={status()}
      connectScope="chosen"
      connecting={false}
      history={{ historyDays: 14, retentionDays: 14 }}
      savingHistory={false}
      savingSend={false}
      savingScope={false}
      result={null}
      now={NOW}
      followUps={<div data-testid="follow-ups-slot" />}
      onRetry={() => {}}
      onConnectScope={() => {}}
      onConnect={() => {}}
      onRelink={() => {}}
      onScope={() => {}}
      onChooseChats={() => {}}
      onAskSuggestion={() => {}}
      onHistory={() => {}}
      onSaveHistory={() => {}}
      onSend={() => {}}
      onSendByWords={() => {}}
      onDisconnect={() => {}}
      {...over}
    />,
  );
const buttons = (out: string) => out.match(/<button[^>]*>/g) ?? [];
const defaults = (out: string) => buttons(out).filter((b) => b.includes('data-variant="default"'));

describe("loading", () => {
  it("shows Cargando WhatsApp… and no link button until the status answers", () => {
    const out = view({ status: undefined });
    expect(out).toContain(es["page.loading"]);
    expect(out).not.toContain(es["card.cta"]);
    expect(out).not.toContain(es["page.linkAgain"]);
    expect(out).not.toContain(es["page.statusHeading"]);
    expect(buttons(out)).toHaveLength(0);
  });
  it("shows the load failure with Try again", () => {
    const out = view({ status: undefined, issue: "offline" });
    expect(out).toContain('role="alert"');
    expect(out).not.toContain(es["card.cta"]);
  });
});

describe("not linked", () => {
  it("shows the lead, what Alter will see, the scope fieldset, the risk box and the one Connect button", () => {
    const out = view({ status: status({ link: null }) });
    expect(out).toContain('data-testid="whatsapp-page"');
    expect(out).toContain(es["page.pill.notLinked"]);
    expect(out).toContain(es["card.lead"]);
    expect(out).toContain(es["card.seeLabel"]);
    expect(out).toContain("Hasta 14 días de historial de esos chats, guardado 14 días como máximo.");
    expect(out).toContain("<fieldset");
    expect(out).toContain(es["card.scopeLegend"]);
    expect(out.match(/type="radio"/g)).toHaveLength(4);
    expect(out).toContain(es["risk.unofficial"]);
    expect(out).toContain(es["risk.privacy"]);
    expect(out).toContain(es["card.cta"]);
    // W1: the risk copy sits directly above the Connect button.
    expect(out.indexOf(es["risk.privacy"])).toBeLessThan(out.indexOf(es["card.cta"]));
    expect(defaults(out)).toHaveLength(1);
    expect(defaults(out)[0]).toContain('data-testid="whatsapp-connect"');
    // Nothing of a link is shown to someone without one.
    expect(out).not.toContain(es["page.disconnect"]);
    expect(out).not.toContain(es["page.sendSwitch"]);
  });
  it("treats a link that never paired or was disconnected as not linked", () => {
    expect(pageState(status({ link: link({ status: "setup" }) }))).toBe("notLinked");
    expect(pageState(status({ link: link({ status: "disconnected" }) }))).toBe("notLinked");
    expect(pageState(status({ link: null, enabled: false }))).toBe("off");
    expect(pageState(status({ link: null, allowed: false }))).toBe("off");
  });
  it("busy Connect cannot be pressed twice", () => {
    const out = view({ status: status({ link: null }), connecting: true });
    const cta = buttons(out).find((b) => b.includes('data-testid="whatsapp-connect"'));
    expect(cta).toContain('disabled=""');
    expect(cta).toContain('aria-busy="true"');
  });
});

describe("linked", () => {
  it("shows the pill, the masked number and the last sync; every other control is outline, ghost or link", () => {
    const out = view();
    expect(pageState(status())).toBe("connected");
    expect(out).toContain(es["page.pill.connected"]);
    expect(out).toContain("Número •••• 123");
    expect(out).toContain("Última sincronización: ");
    expect(out).toContain('dateTime="2026-12-28T11:58:00.000Z"');
    expect(defaults(out)).toHaveLength(0);
    for (const b of buttons(out).filter((x) => x.includes("data-variant"))) {
      expect(b).toMatch(/data-variant="(outline|ghost|link)"/);
    }
    expect(out).toContain(es["page.readsHeading"]);
    expect(out).toContain("12 chats elegidos");
    expect(out).toContain(es["page.historyHeading"]);
    expect(out).toContain(es["page.sendingHeading"]);
    expect(out).toContain('data-testid="follow-ups-slot"');
    expect(out).toContain(es["page.disconnect"]);
    // Section order (§ 4.2).
    const order = [
      es["page.statusHeading"],
      es["page.readsHeading"],
      es["page.historyHeading"],
      es["page.sendingHeading"],
      'data-testid="follow-ups-slot"',
      es["page.disconnect"],
    ].map((s) => out.indexOf(s));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it("reads Aún sin sincronizar before a first sync, and the number by its last three digits only", () => {
    const out = view({ status: status({ link: link({ lastSyncAt: null }) }) });
    expect(out).toContain(es["page.neverSynced"]);
    expect(lastThree("•••• 274")).toBe("274");
    expect(lastThree(null)).toBeNull();
  });
  it("maps every state to the card's tones", () => {
    expect(pagePill("connected", "es")).toEqual({ status: "succeeded", label: "Conectado" });
    expect(pagePill("syncing", "es")).toEqual({ status: "running", label: "Sincronizando" });
    expect(pagePill("linking", "es")).toEqual({ status: "running", label: "Vinculando" });
    expect(pagePill("attention", "es")).toEqual({ status: "failed", label: "Revisa la conexión" });
    expect(pagePill("orgOff", "en")).toEqual({
      status: "cancelled",
      label: "Turned off by your organization",
    });
    expect(pagePill("notLinked", "es")).toEqual({ status: "cancelled", label: "No vinculado" });
  });
});

describe("attention and the switch off", () => {
  it("attention shows the reason and Volver a vincular as the one primary action", () => {
    const out = view({ status: status({ link: link({ status: "attention", attention: "logout" }) }) });
    expect(pageState(status({ link: link({ status: "attention", attention: "logout" }) }))).toBe("attention");
    expect(out).toContain(es["page.attentionLogout"]);
    expect(out).toContain(es["page.linkAgain"]);
    expect(defaults(out)).toHaveLength(1);
    expect(defaults(out)[0]).toContain('data-testid="whatsapp-relink"');
    expect(
      view({ status: status({ link: link({ status: "attention", attention: "replaced" }) }) }),
    ).toContain(es["page.attentionReplaced"]);
    expect(view({ status: status({ link: link({ status: "attention", attention: "auth" }) }) })).toContain(
      es["page.attentionOther"],
    );
  });
  it("switch off with a link shows the org-off line with only Disconnect enabled", () => {
    const out = view({ status: status({ enabled: false }) });
    expect(pageState(status({ enabled: false }))).toBe("orgOff");
    expect(out).toContain(es["page.orgOff"]);
    expect(out).toContain(es["page.pill.off"]);
    const enabled = buttons(out).filter((b) => !b.includes('disabled=""'));
    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toContain('data-testid="whatsapp-disconnect"');
    expect(out.match(/<fieldset[^>]*disabled=""/g)?.length).toBeGreaterThanOrEqual(2);
    for (const select of out.match(/<select[^>]*>/g) ?? []) expect(select).toContain('disabled=""');
  });
});

describe("what Alter reads (W3)", () => {
  it("narrowing the scope asks first, widening never does", () => {
    expect(scopeChoice(link({ scope: "chosen", suggest: true }))).toBe("work");
    expect(scopeChoice(link({ scope: "all" }))).toBe("all");
    expect(scopePurge("all", "chosen")).toBe("toChosen");
    expect(scopePurge("all", "work")).toBe("toChosen");
    expect(scopePurge("chosen", "none")).toBe("toNone");
    expect(scopePurge("all", "none")).toBe("toNone");
    expect(scopePurge("chosen", "all")).toBeNull();
    expect(scopePurge("none", "chosen")).toBeNull();
    expect(scopePurge("chosen", "work")).toBeNull();
    expect(scopePurge("work", "chosen")).toBeNull();
  });
  it("the purge confirm puts the safe button first and focused, the purge destructive", () => {
    const out = render(
      <WhatsAppConfirmBody
        title={es["picker.toNoneTitle"]}
        body={es["picker.toNoneBody"]}
        keep={es["picker.keep"]}
        action={es["picker.removeAction"]}
        onKeep={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(out).toContain("¿Dejar de leer todos tus chats?");
    const [keep, act] = buttons(out);
    expect(keep).toContain('data-initial-focus="true"');
    expect(keep).toContain('data-variant="outline"');
    expect(keep).toContain('data-testid="whatsapp-confirm-keep"');
    expect(act).toContain('data-variant="destructive"');
    expect(out.indexOf(es["picker.keep"])).toBeLessThan(out.indexOf(es["picker.removeAction"]));
  });
  it("saves the mode with the settings revision, the chosen chats only for chosen", () => {
    const ids = ["20000000-0000-4000-8000-000000000001"];
    expect(scopeRequest("work", ids, 5)).toEqual({
      expectedRevision: 5,
      mode: "chosen",
      suggest: true,
      chats: ids,
    });
    expect(scopeRequest("chosen", ids, 5)).toEqual({
      expectedRevision: 5,
      mode: "chosen",
      suggest: false,
      chats: ids,
    });
    expect(scopeRequest("all", ids, 5)).toEqual({ expectedRevision: 5, mode: "all", chats: [] });
    expect(scopeRequest("none", ids, 5)).toEqual({ expectedRevision: 5, mode: "none", chats: [] });
  });
  it("all and none replace the picker with their line", () => {
    expect(view({ status: status({ link: link({ scope: "all" }) }) })).toContain(es["picker.allLine"]);
    const none = view({ status: status({ link: link({ scope: "none" }) }) });
    expect(none).toContain(es["picker.noneLine"]);
    expect(none).not.toContain(es["card.chooseChats"]);
  });
});

describe("history and retention", () => {
  it("offers 1, 3, 7, 14 and 30 days and disables history above the retention with the hint", () => {
    expect(DAY_OPTIONS).toEqual([1, 3, 7, 14, 30]);
    const out = view({ history: { historyDays: 3, retentionDays: 7 } });
    const history = out.slice(out.indexOf('id="whatsapp-history"'), out.indexOf("</select>"));
    expect(history).toMatch(/<option value="14" disabled="">14 días<\/option>/);
    expect(history).toMatch(/<option value="30" disabled="">/);
    expect(history).not.toMatch(/<option value="7" disabled=""/);
    expect(history).toContain(">1 día<");
    expect(out).toContain(es["page.historyOverRetention"]);
  });
  it("Guardar historial is enabled only when something changed", () => {
    const same = buttons(view()).find((b) => b.includes('data-testid="whatsapp-save-history"'));
    expect(same).toContain('disabled=""');
    const changed = buttons(view({ history: { historyDays: 7, retentionDays: 14 } })).find((b) =>
      b.includes('data-testid="whatsapp-save-history"'),
    );
    expect(changed).not.toContain('disabled=""');
  });
  it("shortening retention asks “¿Acortar a {n} días?”; lengthening or history alone does not", () => {
    expect(historyPlan(link(), { historyDays: 3, retentionDays: 3 })).toEqual({
      patch: { expectedRevision: 5, historyDays: 3, retentionDays: 3 },
      shorten: 3,
    });
    expect(historyPlan(link(), { historyDays: 7, retentionDays: 14 })).toEqual({
      patch: { expectedRevision: 5, historyDays: 7 },
      shorten: null,
    });
    expect(
      historyPlan(link({ retentionDays: 7, historyDays: 7 }), { historyDays: 7, retentionDays: 30 }),
    ).toEqual({
      patch: { expectedRevision: 5, retentionDays: 30 },
      shorten: null,
    });
    expect(historyPlan(link(), { historyDays: 14, retentionDays: 14 }).patch).toBeNull();
    const out = render(
      <WhatsAppConfirmBody
        title="¿Acortar a 3 días?"
        body="Se borrarán ya los mensajes de más de 3 días."
        keep="Mantener 14 días"
        action={es["page.shortenAction"]}
        onKeep={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(out).toContain("¿Acortar a 3 días?");
    expect(buttons(out)[0]).toContain('data-initial-focus="true"');
    expect(out).toMatch(/data-initial-focus="true"[^>]*>Mantener 14 días<\/button>/);
  });
});

describe("sending (D-03)", () => {
  it("the switch is off by default, labelled and described", () => {
    const out = view();
    const sw =
      buttons(out).find((b) => b.includes('role="switch"')) ?? out.match(/<[^>]*role="switch"[^>]*>/)?.[0];
    expect(sw).toBeDefined();
    expect(sw).toContain('aria-checked="false"');
    expect(out).toContain(es["page.sendSwitch"]);
    expect(out).toContain(es["page.sendHint"]);
    expect(sw).toMatch(/aria-describedby="[^"]+"/);
    const on = view({ status: status({ link: link({ allowSend: true }) }) });
    expect(on.match(/<[^>]*role="switch"[^>]*>/)?.[0]).toContain('aria-checked="true"');
  });
});

describe("sending on words (ADR-0202)", () => {
  const switches = (out: string) => out.match(/<[^>]*role="switch"[^>]*>/g) ?? [];
  it("is its own switch, off by default, shown only while sending is on", () => {
    expect(view()).not.toContain(es["page.wordsSwitch"]);
    const on = view({ status: status({ link: link({ allowSend: true }) }) });
    expect(on).toContain(es["page.wordsSwitch"]);
    expect(on).toContain(es["page.wordsHint"]);
    expect(switches(on)).toHaveLength(2);
    expect(switches(on)[1]).toContain('aria-checked="false"');
    const words = view({ status: status({ link: link({ allowSend: true, sendByWords: true }) }) });
    expect(switches(words)[1]).toContain('aria-checked="true"');
    expect(PERSONAL_WA_COPY.en["page.wordsSwitch"]).toBe("Send when I ask in my chat");
    expect(es["page.wordsSwitch"]).toBe("Enviar cuando lo pida en mi chat");
  });
  it("the approval switch still says each message is approved on a card", () => {
    expect(es["page.sendHint"]).toMatch(/tarjeta/u);
    expect(PERSONAL_WA_COPY.en["page.wordsHint"]).toMatch(/without a card/u);
  });
});

describe("Disconnect (W3)", () => {
  it("is an outline button with the destructive label, alone at the end", () => {
    const out = view();
    const button = buttons(out).find((b) => b.includes('data-testid="whatsapp-disconnect"'));
    expect(button).toContain('data-variant="outline"');
    expect(button).toContain("text-destructive-text");
    expect(out.lastIndexOf("<button")).toBe(out.indexOf(button ?? "~"));
  });
  it("opens the confirm with Seguir conectado focused and Desconectar y borrar destructive", () => {
    const out = render(
      <WhatsAppConfirmBody
        title={es["page.disconnectTitle"]}
        body={es["page.disconnectBody"]}
        keep={es["page.disconnectKeep"]}
        action={es["page.disconnectAction"]}
        onKeep={() => {}}
        onConfirm={() => {}}
      />,
    );
    const [keep, act] = buttons(out);
    expect(out).toContain(es["page.disconnectTitle"]);
    expect(keep).toContain('data-initial-focus="true"');
    expect(out).toContain(`${es["page.disconnectKeep"]}</button>`);
    expect(act).toContain('data-variant="destructive"');
    expect(out).toContain(`${es["page.disconnectAction"]}</button>`);
  });
  it("shows the result line under the Status heading as role=status", () => {
    for (const [result, key] of [
      ["revoked", "page.disconnectedRevoked"],
      ["unconfirmed", "page.disconnectedUnconfirmed"],
    ] as const) {
      const out = view({ status: status({ link: null }), result });
      const line = out.match(/<p[^>]*data-testid="whatsapp-disconnect-result"[^>]*>[^<]*<\/p>/)?.[0];
      expect(line).toContain('role="status"');
      expect(line).toContain(es[key]);
      expect(out.indexOf(es["page.statusHeading"])).toBeLessThan(out.indexOf(es[key]));
    }
  });
});
