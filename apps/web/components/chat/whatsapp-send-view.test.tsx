import { PersonalSendDetail, WHATSAPP_RISK_SENTENCE, type WhatsAppSendCardView } from "@ocw/contracts";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PERSONAL_WA_COPY } from "@/components/messaging/personal-copy";
import { ApiRequestError } from "@/lib/api";
import {
  canSend,
  discardDraft,
  editIssue,
  followApproval,
  isClamped,
  type SendShownState,
  saveDraftEdit,
  sendByWordsOn,
  sendDraft,
  sendLanguageOf,
  sendPillOf,
  sendPollMs,
  sendViewOf,
  shownSendState,
  WhatsAppSendBody,
} from "./whatsapp-send-view";

/**
 * Phase 34 (D-03, UI-SPEC § 6, W2, W5, T-34-18-01, T-34-18-02): the `whatsapp.send` card body. Without a DOM every state
 * renders through the static body; the press, the edit and the discard through their exported steps.
 */
const es = PERSONAL_WA_COPY.es;
const HASH = "b".repeat(64);
const view = (over: Partial<WhatsAppSendCardView> = {}): WhatsAppSendCardView => ({
  draftId: "10000000-0000-4000-8000-000000000031",
  chatName: "Equipo producto",
  group: true,
  body: "Vale, lo miro mañana.",
  digest: "a".repeat(64),
  tainted: false,
  edited: false,
  state: "pending",
  reason: null,
  recipientWarnings: [],
  ...over,
});
const LONG = Array.from({ length: 20 }, (_, i) => `Línea ${i + 1}`).join("\n");

function body(state: SendShownState, over: Partial<Parameters<typeof WhatsAppSendBody>[0]> = {}) {
  return render(
    <WhatsAppSendBody
      state={state}
      view={view()}
      language="es"
      canDecide
      expanded={false}
      editing={false}
      text=""
      editError={null}
      sentAt="2026-12-28T09:30:00.000Z"
      onExpand={() => {}}
      onSend={() => {}}
      onEdit={() => {}}
      onDiscard={() => {}}
      onText={() => {}}
      onSave={() => {}}
      onCancelEdit={() => {}}
      {...over}
    />,
  );
}
const buttons = (html: string) =>
  [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    label: (m[2] ?? "").replace(/<[^>]+>/g, "").trim(),
    disabled: /\sdisabled=""/.test(m[1] ?? ""),
  }));
const labels = (html: string) => buttons(html).map((b) => b.label);

describe("pending (UI-SPEC § 6)", () => {
  it("says who it is for through untrusted text, the full plate and Discard, Edit, Send in that order", () => {
    const html = body("pending", { view: view({ chatName: "<b>Equipo</b>" }) });
    expect(html).toContain('data-testid="whatsapp-send-card"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain("Para");
    expect(html).toContain("&lt;b&gt;Equipo&lt;/b&gt;");
    expect(html).not.toContain("<b>Equipo</b>");
    expect(html).toContain("Vale, lo miro mañana.");
    expect(html).toContain("whitespace-pre-wrap");
    expect(labels(html)).toEqual([es["send.discard"], es["send.edit"], es["send.send"]]);
    expect(buttons(html).every((b) => !b.disabled)).toBe(true);
    expect(html).not.toContain(es["send.tainted"]);
    expect(html).not.toContain(es["send.edited"]);
  });

  it("tags a draft written after reading WhatsApp and one the member edited", () => {
    const html = body("pending", { view: view({ tainted: true, edited: true }) });
    expect(html).toContain(es["send.tainted"]);
    expect(html).toContain(es["send.edited"]);
  });

  it("clamps a long text at 12 lines: Send stays disabled with the read-first hint until Show all", () => {
    expect(isClamped(LONG)).toBe(true);
    expect(isClamped("corto")).toBe(false);
    expect(isClamped("x".repeat(12 * 80 + 1))).toBe(true);
    const clamped = body("pending", { view: view({ body: LONG }) });
    expect(clamped).toContain("line-clamp-12");
    expect(clamped).toContain(es["send.showAll"]);
    expect(clamped).toContain(es["send.readFirst"]);
    const send = buttons(clamped).find((b) => b.label === es["send.send"]);
    expect(send?.disabled).toBe(true);
    const hintId = /id="([^"]+)"[^>]*>Abre el texto completo/.exec(clamped)?.[1];
    expect(clamped).toMatch(
      new RegExp(`aria-describedby="${hintId}"[^>]*disabled=""|disabled=""[^>]*aria-describedby="${hintId}"`),
    );
    const open = body("pending", { view: view({ body: LONG }), expanded: true });
    expect(open).not.toContain("line-clamp-12");
    expect(open).not.toContain(es["send.readFirst"]);
    expect(buttons(open).find((b) => b.label === es["send.send"])?.disabled).toBe(false);
    const ok = { recipientKnown: true };
    expect(canSend({ ...ok, state: "pending", clamped: true, expanded: false, editing: false })).toBe(false);
    expect(canSend({ ...ok, state: "pending", clamped: true, expanded: true, editing: false })).toBe(true);
    expect(canSend({ ...ok, state: "pending", clamped: false, expanded: false, editing: true })).toBe(false);
    expect(canSend({ ...ok, state: "sending", clamped: false, expanded: false, editing: false })).toBe(false);
  });

  it("an unnamed recipient is never sendable: the warning replaces the name, Edit and Discard still work", () => {
    expect(
      canSend({ state: "pending", clamped: false, expanded: false, editing: false, recipientKnown: false }),
    ).toBe(false);
    expect(
      canSend({ state: "pending", clamped: true, expanded: true, editing: false, recipientKnown: false }),
    ).toBe(false);
    const html = body("pending", { view: view({ chatName: null }) });
    expect(html).toContain(es["send.unknownRecipient"]);
    expect(html).toMatch(/role="alert"[^>]*>[\s\S]*No sé a quién va este mensaje/);
    // The old fallback named the app, never a recipient: it is gone.
    expect(html).not.toMatch(/font-semibold">WhatsApp</);
    const shown = buttons(html);
    expect(shown.map((b) => b.label)).toEqual([es["send.discard"], es["send.edit"], es["send.send"]]);
    expect(shown.map((b) => b.disabled)).toEqual([false, false, true]);
    const send = /<button\b([^>]*)>(?:(?!<\/button>)[\s\S])*Enviar mensaje/.exec(html)?.[1] ?? "";
    const warningId = /id="([^"]+)"[^>]*role="alert"|role="alert"[^>]*id="([^"]+)"/.exec(html);
    expect(send).toContain(`aria-describedby="${warningId?.[1] ?? warningId?.[2]}`);
    const en = body("pending", { view: view({ chatName: null }), language: "en" });
    expect(en).toContain(
      "I can&#x27;t tell who this goes to. Name this chat in WhatsApp to send it from Alter.",
    );
    expect(PERSONAL_WA_COPY.en["send.unknownRecipient"]).toBe(
      "I can't tell who this goes to. Name this chat in WhatsApp to send it from Alter.",
    );
    expect(es["send.unknownRecipient"]).toBe(
      "No sé a quién va este mensaje. Ponle nombre a este chat en WhatsApp para poder enviarlo desde Alter.",
    );
  });

  it("warns under the name when the recipient chose it or another chat shares it, and Send names the warning", () => {
    // 34 security review, finding 1: the server binds these warnings into the hash; the card always shows them.
    const html = body("pending", {
      view: view({ chatName: "Laura", group: false, recipientWarnings: ["self_named", "same_name"] }),
    });
    expect(html).toContain(es["send.recipientSelfNamed"]);
    expect(html).toContain(es["send.recipientSameName"]);
    const warning = /id="([^"]+)"[^>]*data-testid="whatsapp-send-recipient-warning"/.exec(html)?.[1];
    expect(warning).toBeTruthy();
    const send = /<button\b([^>]*)>(?:(?!<\/button>)[\s\S])*Enviar mensaje/.exec(html)?.[1] ?? "";
    expect(send).toContain(warning);
    // Still the owner's choice once they read it: Send stays available.
    expect(buttons(html).map((b) => b.disabled)).toEqual([false, false, false]);
    // No warning, no line; and a sent card no longer shows it.
    expect(body("pending")).not.toContain("whatsapp-send-recipient-warning");
    expect(body("sent", { view: view({ state: "sent", recipientWarnings: ["self_named"] }) })).not.toContain(
      "whatsapp-send-recipient-warning",
    );
    expect(PERSONAL_WA_COPY.en["send.recipientSelfNamed"]).toBe(
      "This name may be the one the person chose for themselves, not one from your contacts. Check who this is before you send.",
    );
    expect(PERSONAL_WA_COPY.en["send.recipientSameName"]).toBe(
      "Another of your WhatsApp chats has the same name. Check this is the right one before you send.",
    );
    expect(es["send.recipientSelfNamed"]).toBe(
      "Este nombre puede ser el que la persona eligió para sí misma, no uno de tus contactos. Comprueba quién es antes de enviar.",
    );
    expect(es["send.recipientSameName"]).toBe(
      "Otro de tus chats de WhatsApp tiene el mismo nombre. Comprueba que es el correcto antes de enviar.",
    );
  });

  it("with sending off, says the press turns it on, shows the risk first and names the button for it (ADR-0189)", () => {
    const html = body("pending", { view: view({ turnsOnSending: true }) });
    expect(html).toContain(es["send.turnsOn"]);
    expect(html).toContain(es["risk.unofficial"]);
    const note = /id="([^"]+)"[^>]*data-testid="whatsapp-send-turns-on"/.exec(html)?.[1];
    expect(note).toBeTruthy();
    expect(labels(html)).toEqual([es["send.discard"], es["send.edit"], es["send.turnOnAndSend"]]);
    const send = /<button\b([^>]*)>(?:(?!<\/button>)[\s\S])*Activar el envío y enviar/.exec(html)?.[1] ?? "";
    expect(send).toContain(note);
    // Sent or not, a settled card no longer offers to turn anything on; nor does a card with sending already on.
    expect(body("sent", { view: view({ state: "sent", turnsOnSending: true }) })).not.toContain(
      es["send.turnsOn"],
    );
    expect(labels(body("pending"))).toContain(es["send.send"]);
    // The page's risk words are the server's, so the agent tells the same sentence the card shows.
    expect(PERSONAL_WA_COPY.en["risk.unofficial"]).toBe(WHATSAPP_RISK_SENTENCE.en);
    expect(es["risk.unofficial"]).toBe(WHATSAPP_RISK_SENTENCE.es);
  });

  it("warns that a group's name is set by its members and that it changed", () => {
    const html = body("pending", { view: view({ recipientWarnings: ["group_named", "name_changed"] }) });
    expect(html).toContain(es["send.recipientGroupNamed"]);
    expect(html).toContain(es["send.recipientRenamed"]);
    expect(PERSONAL_WA_COPY.en["send.recipientGroupNamed"]).toBe(
      "A group's name is set by its members. Check who is in this group before you send.",
    );
    expect(PERSONAL_WA_COPY.en["send.recipientRenamed"]).toBe(
      "This group's name changed since you last sent to it. Check it's still the group you mean.",
    );
    expect(es["send.recipientGroupNamed"]).toBe(
      "El nombre de un grupo lo ponen sus miembros. Comprueba quién está en este grupo antes de enviar.",
    );
    expect(es["send.recipientRenamed"]).toBe(
      "El nombre de este grupo ha cambiado desde la última vez que le enviaste. Comprueba que sigue siendo el grupo que quieres.",
    );
  });

  it("says Group in words next to a group's name, never next to a person's (ADR-0189)", () => {
    const html = body("pending", { view: view({ recipientWarnings: ["group_named"] }) });
    expect(html).toMatch(/data-testid="whatsapp-send-group"[^>]*>· Grupo</u);
    expect(html.indexOf("Equipo producto")).toBeLessThan(html.indexOf("whatsapp-send-group"));
    expect(body("pending", { view: view({ group: false, chatName: "Laura" }) })).not.toContain(
      "whatsapp-send-group",
    );
    expect(PERSONAL_WA_COPY.en["picker.group"]).toBe("Group");
  });

  it("offers Next time, send without asking beside Send while sending on words is off, never as Send (ADR-0202)", () => {
    const off = body("pending", { view: view({ sendByWordsOff: true }) });
    expect(labels(off)).toContain(es["send.wordsNext"]);
    expect(labels(off)).toContain(es["send.send"]);
    expect(labels(off).indexOf(es["send.wordsNext"])).not.toBe(labels(off).indexOf(es["send.send"]));
    expect(labels(body("pending"))).not.toContain(es["send.wordsNext"]);
    expect(labels(body("pending", { view: view({ sendByWordsOff: true }), canDecide: false }))).not.toContain(
      es["send.wordsNext"],
    );
    expect(labels(body("sent", { view: view({ sendByWordsOff: true }) }))).not.toContain(
      es["send.wordsNext"],
    );
    expect(PERSONAL_WA_COPY.en["send.wordsNext"]).toBe("Next time, send without asking");
  });

  it("offers no action to a reader who may not decide", () => {
    expect(labels(body("pending", { canDecide: false }))).toEqual([]);
  });
});

describe("the press, the edit and the discard", () => {
  it("Send approves the shown hash once; a changed draft reads changed; a failure keeps it pending", async () => {
    const decide = vi.fn(async () => {});
    expect(await sendDraft(decide, HASH)).toBe("sent");
    expect(decide).toHaveBeenCalledWith({ outcome: "approved", actionHash: HASH });
    const changed = vi.fn(async () => {
      throw new ApiRequestError(409, "approval_action_changed", "changed");
    });
    expect(await sendDraft(changed, HASH)).toBe("changed");
    const down = vi.fn(async () => {
      throw new ApiRequestError(503, "unavailable", "x");
    });
    expect(await sendDraft(down, HASH)).toBe("failed");
  });

  it("sending disables every button and says Sending", () => {
    const html = body("sending");
    expect(html).toContain('data-state="sending"');
    expect(html).toContain(es["send.sending"]);
    expect(buttons(html).length).toBe(3);
    expect(buttons(html).every((b) => b.disabled)).toBe(true);
  });

  it("Edit turns the plate into a labelled textarea with a 4096 counter, saves with the digest and refuses empty", async () => {
    const html = body("pending", { editing: true, text: "Hola" });
    expect(html).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Texto del mensaje<\/label>/);
    expect(html).toContain('maxLength="4096"');
    expect(html).toMatch(/4\s*\/ 4096/);
    expect(labels(html)).toEqual([es["send.discardEdit"], es["send.saveEdit"]]);
    expect(editIssue("   ")).toBe("empty");
    expect(editIssue("ok")).toBeNull();
    expect(body("pending", { editing: true, text: " ", editError: "empty" })).toContain(es["send.emptyEdit"]);

    const run = vi.fn(async () => ({ ok: true as const, data: view() }));
    const v = view();
    expect(await saveDraftEdit(run, v, "Nuevo texto")).toBe("saved");
    expect(run).toHaveBeenCalledWith({ id: v.draftId, body: "Nuevo texto", expectedDigest: v.digest });
    const never = vi.fn();
    expect(await saveDraftEdit(never, v, "  ")).toBe("empty");
    expect(never).not.toHaveBeenCalled();
    const conflict = vi.fn(async () => ({
      ok: false as const,
      error: new ApiRequestError(409, "draft_changed", "x"),
    }));
    expect(await saveDraftEdit(conflict, v, "Otro")).toBe("changed");
  });

  it("Discard denies in one tap with the shown hash", async () => {
    const decide = vi.fn(async () => {});
    expect(await discardDraft(decide, HASH)).toBe("discarded");
    expect(decide).toHaveBeenCalledWith({ outcome: "denied", actionHash: HASH });
  });
});

describe("every outcome (UI-SPEC § 6 states)", () => {
  it("shows the pill, the line and the actions of each state; unconfirmed offers nothing", () => {
    const sent = body("sent");
    expect(sent).toContain('data-state="sent"');
    expect(sent).toContain("Enviado");
    expect(labels(sent)).toEqual([]);

    const unconfirmed = body("unconfirmed");
    expect(unconfirmed).toContain(es["send.unconfirmed"]);
    expect(labels(unconfirmed)).toEqual([]);
    expect(unconfirmed).not.toContain("<button");

    expect(body("refused", { view: view({ body: null }) })).toContain(es["send.refused"]);
    const discarded = body("discarded", { view: view({ body: null }) });
    expect(discarded).not.toContain("Vale, lo miro");
    expect(labels(discarded)).toEqual([]);
    const expired = body("expired", { view: view({ body: null }) });
    expect(expired).toContain(es["send.expired"]);
    expect(labels(expired)).toEqual([]);
    const blocked = body("blocked", { view: view({ reason: "chat_not_allowed" }) });
    expect(blocked).toContain("Ya no se puede enviar: el chat ya no está permitido.");
    expect(labels(blocked)).toEqual([]);
    expect(body("blocked", { view: view({ reason: "org_off" }) })).toContain(es["send.blockedOrgOff"]);
    const changed = body("changed");
    expect(changed).toContain(es["send.changed"]);
    expect(labels(changed)).toEqual([es["send.discard"], es["send.edit"], es["send.send"]]);
  });

  it("maps each state to its UI-SPEC pill", () => {
    const pills = Object.fromEntries(
      (
        [
          "pending",
          "sending",
          "sent",
          "unconfirmed",
          "refused",
          "discarded",
          "expired",
          "blocked",
          "changed",
        ] as const
      ).map((s) => [s, sendPillOf(s, "es")]),
    );
    expect(pills).toEqual({
      pending: { status: "pending", label: "Pendiente" },
      sending: { status: "running", label: "Enviando" },
      sent: { status: "succeeded", label: "Enviado" },
      unconfirmed: { status: "pending", label: "Sin confirmar" },
      refused: { status: "failed", label: "No enviado" },
      discarded: { status: "cancelled", label: "Descartado" },
      expired: { status: "cancelled", label: "Caducado" },
      blocked: { status: "failed", label: "No enviado" },
      changed: { status: "pending", label: "Pendiente" },
    });
  });

  it("the shown state: the server's, then this tab's press and conflict on a pending draft only", () => {
    expect(shownSendState(view(), "idle")).toBe("pending");
    expect(shownSendState(view(), "sending")).toBe("sending");
    expect(shownSendState(view(), "changed")).toBe("changed");
    expect(shownSendState(view({ state: "sent" }), "sending")).toBe("sent");
    expect(shownSendState(view({ state: "unconfirmed" }), "changed")).toBe("unconfirmed");
    expect(sendLanguageOf("Borrador de WhatsApp para revisar")).toBe("es");
    expect(sendLanguageOf("WhatsApp draft to review")).toBe("en");
  });
});

describe("the kind labels (approval lists, chat rows, review page)", () => {
  it("labels whatsapp.send as WhatsApp with MessageCircle and Review message", async () => {
    const { kindMeta } = await import("@/components/agent/approvals/approval-item");
    const { pendingAction } = await import("@/components/agent/agent-chat-row");
    const { MessageCircle } = await import("lucide-react");
    expect(kindMeta("whatsapp.send")).toEqual({ label: "WhatsApp", icon: MessageCircle });
    const item = { type: "approval", approval: { kind: "whatsapp.send" } } as Parameters<
      typeof pendingAction
    >[0];
    expect(pendingAction(item, 1)).toBe("Review message");
    // Other kinds are unchanged.
    expect(kindMeta("tool.call").label).toBe("Action");
  });

  it("the review page renders the send view for its owner", async () => {
    const { WhatsAppSendReview } = await import("@/components/approvals/approval-review");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const qc = new QueryClient();
    const detail = {
      id: "10000000-0000-4000-8000-000000000041",
      kind: "whatsapp.send",
      mode: "server_apply",
      status: "pending",
      actionHash: HASH,
      requestedBy: { agentId: null, userId: null, displayName: "Alter" },
      createdAt: "2026-12-28T09:00:00.000Z",
      expiresAt: "2026-12-28T10:00:00.000Z",
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
      resultCode: null,
      viewerCan: ["decide"],
      view: { type: "fields", title: "Borrador de WhatsApp para revisar", fields: [], whatsappSend: view() },
    } as unknown as Parameters<typeof WhatsAppSendReview>[0]["detail"];
    const html = render(
      <QueryClientProvider client={qc}>
        <WhatsAppSendReview detail={detail} send={view()} back={null} refetch={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-kind="whatsapp.send"');
    expect(html).toContain('data-testid="whatsapp-send-card"');
    expect(labels(html)).toEqual([es["send.discard"], es["send.edit"], es["send.send"]]);
  });
});

describe("34-20: the card reads the owner's server view and follows an edit (34-16 hand-off)", () => {
  const A1 = "10000000-0000-4000-8000-000000000051",
    A2 = "10000000-0000-4000-8000-000000000052";
  const { draftId, ...rest } = view();
  const detail = PersonalSendDetail.parse({
    approvalId: A1,
    draftId,
    actionHash: HASH,
    replacedBy: null,
    view: rest,
  });

  it("composes the card view from GET /me/whatsapp/sends/:approvalId", () => {
    expect(sendViewOf(detail)).toEqual(view());
  });

  it("follows the newer approval an edit re-issued, and stays on a request nobody replaced", () => {
    expect(followApproval(A1, detail)).toBe(A1);
    expect(followApproval(A1, { ...detail, replacedBy: A2 })).toBe(A2);
    expect(followApproval(A1, undefined)).toBe(A1);
  });

  it("re-reads the server view only while the worker is sending, so an approved card reaches Sent on its own", () => {
    expect(sendPollMs(undefined)).toBe(0);
    expect(sendPollMs({ ...detail, view: { ...detail.view, state: "sending" } })).toBe(2000);
    for (const state of [
      "pending",
      "sent",
      "unconfirmed",
      "refused",
      "discarded",
      "expired",
      "blocked",
    ] as const)
      expect(sendPollMs({ ...detail, view: { ...detail.view, state } })).toBe(0);
  });

  it("words every server block reason, recipient_unknown and hidden_characters included, in both languages", () => {
    const en = PERSONAL_WA_COPY.en;
    for (const [reason, key] of [
      ["sending_off", "send.blockedSendingOff"],
      ["recipient_unknown", "send.blockedRecipient"],
      ["hidden_characters", "send.blockedHidden"],
      ["chat", "send.blockedChat"],
      ["disconnected", "send.blockedDisconnected"],
      ["org_off", "send.blockedOrgOff"],
    ] as const) {
      expect(body("blocked", { view: view({ reason }) }), reason).toContain(es[key]);
      expect(body("blocked", { view: view({ reason }), language: "en" }), reason).toContain(en[key]);
    }
    expect(es["send.blockedRecipient"]).not.toBe(es["send.blockedDisconnected"]);
    expect(es["send.blockedHidden"]).not.toBe(es["send.blockedDisconnected"]);
  });
});

describe("Next time, send without asking (ADR-0202)", () => {
  it("turns the switch on through the page's own settings route, at the revision it read, and never decides the card", async () => {
    const read = vi.fn(async () => ({ link: { settingsRevision: 7 } }));
    const patch = vi.fn(async () => ({}));
    expect(await sendByWordsOn(read, patch)).toBe("on");
    expect(patch).toHaveBeenCalledWith({ expectedRevision: 7, sendByWords: true });
    const failing = vi.fn(async () => {
      throw new ApiRequestError(409, "changed", "changed");
    });
    expect(await sendByWordsOn(read, failing)).toBe("failed");
    expect(await sendByWordsOn(async () => ({ link: null }), patch)).toBe("failed");
  });
});
