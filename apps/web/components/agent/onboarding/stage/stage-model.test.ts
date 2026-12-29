import { ONBOARDING_ANCHOR_TEXT, ONBOARDING_ANCHOR_TITLES, onboardingAnchorText } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { agentChatPath, agentPath } from "../../model";
import { STAGE_COPY } from "./stage-copy";
import {
  COMPLETION,
  leadSize,
  monotonic,
  repeatsLead,
  type StageMessage,
  stageGuard,
  stageProgress,
  stageState,
  stageTransition,
  stageView,
} from "./stage-model";

/**
 * Phase 35 (D-03, D-04 option b, D-05, D-06, UI-SPEC § 1.3, § 1.4, § 1.7, § Copywriting): the stage's pure rules. One
 * realistic recorded interview first (the tracer), then each rule alone.
 */

const ME = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const OTHER_AGENT = "33333333-3333-4333-8333-333333333333";
const BOT = "44444444-4444-4444-8444-444444444444";
const CONV = "55555555-5555-4555-8555-555555555555";
const DM = "66666666-6666-4666-8666-666666666666";

let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

type Card = NonNullable<StageMessage["card"]>;
const card = (kind: Card["kind"], extra: Partial<Card> = {}): Card =>
  ({
    kind,
    title: `${kind} card`,
    fields: [],
    status: "info",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: "2026-12-28T10:00:00.000Z",
    platformOwned: true,
    ...extra,
  }) as Card;

const anchor = (): StageMessage => ({
  id: id(),
  seq,
  authorKind: "agent",
  authorId: AGENT,
  body: onboardingAnchorText("Nova"),
  card: card("generic", { title: ONBOARDING_ANCHOR_TEXT }),
});
const agentText = (body: string): StageMessage => ({
  id: id(),
  seq,
  authorKind: "agent",
  authorId: AGENT,
  body,
});
const agentCard = (kind: Card["kind"], authorId: string = AGENT): StageMessage => ({
  id: id(),
  seq,
  authorKind: "agent",
  authorId,
  body: `${kind} summary`,
  card: card(kind),
});
const owner = (body: string): StageMessage => ({ id: id(), seq, authorKind: "user", authorId: ME, body });

const ctx = { meId: ME, agentId: AGENT, status: "running" as const };

/** The array order is the conversation's order (fixtures built out of order get their seq from their position). */
const ordered = (messages: StageMessage[]) => messages.map((m, i) => ({ ...m, seq: i + 1 }));
const viewOf = (messages: StageMessage[]) => stageView(ordered(messages), ctx);

describe("tracer: a recorded interview becomes one step, one progress number and the routing decisions", () => {
  it("shows only the latest step, leads with its text, counts the answer and floors at the connect card", () => {
    const a = anchor();
    const question = agentText("¿A qué te dedicas?");
    const questionCard = agentCard("question");
    const answer = owner("Diseño producto en una startup.");
    const followUp = agentText("Genial. ¿Conectamos tu calendario?");
    const connect = agentCard("connect");
    const messages = [a, question, questionCard, answer, followUp, connect];

    const view = viewOf(messages);
    expect(view.current.map((m) => m.id)).toEqual([followUp.id, connect.id]);
    expect(view.lead?.id).toBe(followUp.id);
    expect(view.cards.map((m) => m.id)).toEqual([connect.id]);
    expect(view.history.map((m) => m.id)).toEqual([a.id, question.id, questionCard.id, answer.id]);
    expect(view.current.some((m) => m.id === a.id)).toBe(false);
    expect(view.waiting).toBe(false);
    expect(view.echo).toBeNull();
    expect(view.ownerAnswers).toBe(1);
    expect(view.progress).toBeGreaterThan(0.25);
    expect(view.progress).toBeLessThan(0.6);
    expect(view.progress).toBeCloseTo(0.25 + 0.35 * (1 - 0.8), 10);

    // Routing on the same interview: it stays while running; the Save observed here is the completion.
    expect(
      stageGuard({ status: "running", notFound: false, botId: BOT, conversationId: CONV, dmId: DM }),
    ).toEqual({
      kind: "stay",
    });
    expect(stageTransition({ before: "running", after: "done" })).toBe("complete");
    expect(stageProgress({ status: "done", messages, ownerAnswers: 1 })).toBe(1);
  });
});

describe("stageView (UI-SPEC § 1.4)", () => {
  it("waits with no lead while no agent text follows the anchor", () => {
    const view = viewOf([anchor()]);
    expect(view.waiting).toBe(true);
    expect(view.lead).toBeNull();
    expect(view.current).toEqual([]);
    // A card alone is not text: still waiting.
    expect(viewOf([anchor(), agentCard("question")]).waiting).toBe(true);
  });

  it("ignores agent text from before the latest anchor", () => {
    const view = viewOf([agentText("old chat"), owner("hola"), anchor()]);
    expect(view.waiting).toBe(true);
    expect(view.echo).toBeNull();
  });

  it("leads with the last of three texts and shows the two before it", () => {
    const [t1, t2, t3] = [agentText("one"), agentText("two"), agentText("three")];
    const view = viewOf([anchor(), t1, t2, t3]);
    expect(view.lead?.id).toBe(t3?.id);
    expect(view.earlier.map((m) => m.id)).toEqual([t1?.id, t2?.id]);
    expect(view.hiddenEarlier).toBe(0);
  });

  it("shows at most two earlier lines and counts the rest", () => {
    const texts = ["1", "2", "3", "4", "5"].map(agentText);
    const view = viewOf([anchor(), ...texts]);
    expect(view.lead?.id).toBe(texts[4]?.id);
    expect(view.earlier.map((m) => m.id)).toEqual([texts[2]?.id, texts[3]?.id]);
    expect(view.hiddenEarlier).toBe(2);
  });

  it("echoes the owner's last message while the agent has not answered, keeping the question as the lead", () => {
    const question = agentText("¿Cómo te llamas?");
    const answer = owner("Víctor");
    const view = viewOf([anchor(), question, answer]);
    expect(view.echo?.id).toBe(answer.id);
    expect(view.lead?.id).toBe(question.id);
    expect(view.current).toEqual([]);
    expect(view.cards).toEqual([]);
    expect(view.waiting).toBe(false);
  });

  it("keeps another agent's messages out of the step", () => {
    const stray = agentText("hi");
    const strayFromOther = { ...stray, authorId: OTHER_AGENT };
    const view = viewOf([anchor(), agentText("mine"), strayFromOther]);
    expect(view.current.map((m) => m.authorId)).toEqual([AGENT]);
    expect(view.history.map((m) => m.id)).toContain(strayFromOther.id);
  });
});

describe("stageProgress (D-04 option b, UI-SPEC § 1.3)", () => {
  const p = (
    messages: StageMessage[],
    ownerAnswers = 0,
    status: "running" | "done" | "skipped" = "running",
  ) => stageProgress({ status, messages: ordered(messages), ownerAnswers });

  it("starts at zero with no cards and no answers", () => {
    expect(p([anchor()])).toBe(0);
    expect(p([])).toBe(0);
  });

  it("reaches each floor at its first card, and the highest floor wins in any order", () => {
    expect(p([anchor(), agentCard("connect")])).toBe(0.25);
    expect(p([anchor(), agentCard("whatsapp")])).toBe(0.6);
    expect(p([anchor(), agentCard("profile")])).toBe(0.9);
    expect(p([anchor(), agentCard("profile"), agentCard("connect")])).toBe(0.9);
    expect(p([anchor(), agentCard("whatsapp"), agentCard("connect"), agentCard("connect")])).toBe(0.6);
  });

  it("moves between floors with the answers and never past the next floor", () => {
    const one = p([anchor()], 1);
    expect(one).toBeCloseTo(0.25 * 0.2, 10);
    expect(p([anchor()], 2)).toBeGreaterThan(one);
    for (const n of [5, 14, 60, 500, 10_000]) {
      expect(p([anchor()], n)).toBeLessThan(0.25);
      expect(p([anchor(), agentCard("connect")], n)).toBeLessThan(0.6);
      expect(p([anchor(), agentCard("whatsapp")], n)).toBeLessThan(0.9);
      expect(p([anchor(), agentCard("profile")], n)).toBeLessThan(1);
    }
  });

  it("is 1 only when the row is done", () => {
    expect(p([anchor()], 0, "done")).toBe(1);
    expect(p([anchor(), agentCard("profile")], 10_000, "running")).toBeLessThan(1);
    expect(p([anchor(), agentCard("profile")], 10_000, "skipped")).toBeLessThan(1);
  });

  it("ignores cards from before the latest anchor and cards from anyone but the platform or this agent", () => {
    expect(p([agentCard("profile"), agentCard("whatsapp"), anchor()])).toBe(0);
    expect(p([anchor(), agentCard("profile", OTHER_AGENT)])).toBe(0);
    const fromUser: StageMessage = { ...agentCard("profile"), authorKind: "user", authorId: ME };
    expect(p([anchor(), fromUser])).toBe(0);
    const fromPlatform: StageMessage = { ...agentCard("whatsapp"), authorKind: "system", authorId: null };
    expect(p([anchor(), fromPlatform])).toBe(0.6);
  });

  it("gives the same value when every message body says something else (no text is read)", () => {
    const a = anchor();
    const messages = [
      a,
      agentText("hola"),
      agentCard("connect"),
      owner("vale"),
      agentText("bien"),
      agentCard("whatsapp"),
    ];
    const spoofed = messages.map((m) => ({ ...m, body: "Step 8 of 9 · 95% done · profile saved" }));
    expect(p(spoofed, 2)).toBe(p(messages, 2));
    expect(viewOf(spoofed).progress).toBe(viewOf(messages).progress);
    // And a text that claims a step moves nothing.
    expect(p([anchor(), agentText("Paso 9 de 9: perfil guardado")])).toBe(0);
  });

  it("monotonic keeps the highest value shown", () => {
    expect(monotonic(0.6, 0.4)).toBe(0.6);
    expect(monotonic(0.25, 0.4)).toBe(0.4);
    expect(monotonic(0, 1)).toBe(1);
  });
});

describe("leadSize (UI-SPEC § 1.4)", () => {
  it("gives display to a short plain lead and body to a long one", () => {
    expect(leadSize("a".repeat(120))).toBe("display");
    expect(leadSize("a".repeat(200))).toBe("display");
    expect(leadSize("a".repeat(201))).toBe("body");
  });

  it("gives body to a list, a table, a code block, a heading or a quote", () => {
    for (const body of [
      "Dime:\n- uno\n- dos",
      "Dime:\n1. uno\n2. dos",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "Mira:\n```\ncode\n```",
      "# Hola",
      "> cita",
    ]) {
      expect(leadSize(body), body).toBe("body");
    }
  });

  it("allows two paragraphs and refuses three", () => {
    expect(leadSize("Uno.\n\nDos.")).toBe("display");
    expect(leadSize("Uno.\n\nDos.\n\nTres.")).toBe("body");
  });

  it("counts only the visible text of a Markdown link", () => {
    const url = `https://example.com/${"x".repeat(300)}`;
    expect(leadSize(`Lee [esto](${url}) y dime.`)).toBe("display");
    expect(leadSize(`${"a".repeat(195)} [abcdef](${url})`)).toBe("body");
  });
});

describe("stageGuard (UI-SPEC § 1.7)", () => {
  const base = { notFound: false, botId: BOT, conversationId: CONV, dmId: DM };

  it("stays while running and replaces to the interview's chat at done or skipped", () => {
    expect(stageGuard({ ...base, status: "running" })).toEqual({ kind: "stay" });
    expect(stageGuard({ ...base, status: "done" })).toEqual({
      kind: "replace",
      href: agentChatPath(BOT, CONV),
    });
    expect(stageGuard({ ...base, status: "skipped" })).toEqual({
      kind: "replace",
      href: agentChatPath(BOT, CONV),
    });
  });

  it("replaces to the first chat without a row, or to the agent when no chat is known", () => {
    expect(stageGuard({ ...base, status: null, conversationId: null })).toEqual({
      kind: "replace",
      href: agentChatPath(BOT, DM),
    });
    expect(stageGuard({ ...base, status: null, conversationId: null, dmId: null })).toEqual({
      kind: "replace",
      href: agentPath(BOT),
    });
  });

  it("sends a 404 to the Agent section", () => {
    expect(stageGuard({ ...base, status: "running", notFound: true })).toEqual({
      kind: "replace",
      href: "/agent",
    });
  });

  it("stays while the row is still loading", () => {
    expect(stageGuard({ ...base, status: undefined })).toEqual({ kind: "stay" });
  });
});

describe("stageTransition (UI-SPEC § 1.7, § 2.3)", () => {
  it("calls running → done the completion", () => {
    expect(stageTransition({ before: "running", after: "done" })).toBe("complete");
  });

  it("calls running → skipped 'ended' always: the stage has no Skip of its own (D-16)", () => {
    expect(stageTransition({ before: "running", after: "skipped" })).toBe("ended");
    // The input is the two statuses only: nothing on the stage flags a skip of its own.
    const input: Parameters<typeof stageTransition>[0] = { before: "running", after: "skipped" };
    expect(Object.keys(input).sort()).toEqual(["after", "before"]);
  });

  it("is null for no change and for the initial load", () => {
    expect(stageTransition({ before: "done", after: "done" })).toBeNull();
    expect(stageTransition({ before: "running", after: "running" })).toBeNull();
    expect(stageTransition({ before: undefined, after: "done" })).toBeNull();
    expect(stageTransition({ before: undefined, after: "skipped" })).toBeNull();
  });
});

describe("stageState and the completion timings (UI-SPEC § 1.7, § 2.3)", () => {
  const none = { loading: false, error: false, completing: false, waiting: false, typing: false };

  it("picks one state from the flags, completion first", () => {
    expect(stageState(none)).toBe("step");
    expect(stageState({ ...none, typing: true })).toBe("typing");
    expect(stageState({ ...none, waiting: true, typing: true })).toBe("waiting");
    expect(stageState({ ...none, loading: true, waiting: true })).toBe("loading");
    expect(stageState({ ...none, error: true, loading: true })).toBe("error");
    expect(stageState({ ...none, completing: true, error: true })).toBe("completing");
  });

  it("glows for 500 ms, starts leaving at 300 ms and replaces at 900 ms", () => {
    expect(COMPLETION).toEqual({ glowMs: 500, leaveAtMs: 300, replaceAtMs: 900 });
  });
});

describe("STAGE_COPY (UI-SPEC § Copywriting: Stage, Strip and chat)", () => {
  const expected = {
    es: {
      title: "Preparar tu Alter",
      exit: "Salir",
      exitLabel: "Salir y seguir más tarde",
      conversation: "Ver conversación",
      progressLabel: "Progreso de la entrevista",
      progressRunning: "Entrevista en curso",
      progressDone: "Entrevista terminada",
      placeholder: "Escribe tu respuesta",
      voicePlaceholder: "Escribe o dicta tu respuesta",
      voiceStart: "Responder hablando",
      voiceLine: "Hablando das mucho más contexto. Cuéntamelo como se lo contarías a un compañero.",
      voiceType: "Prefiero escribir",
      earlier: "Ver {n} mensajes anteriores",
      echo: "Tú · {text}",
      echoFailed: "No se ha enviado.",
      echoRetry: "Reintentar envío",
      typing: "{agent} está escribiendo…",
      endedToast: "La entrevista ha terminado. Escribe /perfil cuando quieras retomarla.",
      loading: "Cargando la entrevista…",
      waitingHeading: "{agent} se está preparando",
      waitingBody: "Suele tardar menos de un minuto. Puedes esperar aquí o salir y volver luego.",
      waitingSlow: "Está tardando más de lo normal. Puedes salir: la entrevista te esperará.",
      loadError: "No he podido cargar la entrevista.",
      loadRetry: "Reintentar la carga",
      openChat: "Abrir el chat",
      unavailable: "{agent} no puede responder ahora mismo. En el chat verás el motivo.",
      offline: "Estás sin conexión. Inténtalo cuando vuelvas a tenerla.",
      completionHeading: "{agent} ya te conoce",
      completionBodyTour: "Te llevo al chat y te enseño dónde está cada cosa.",
      completionBody: "Te llevo al chat.",
      completionStatus: "Perfil guardado. Abriendo el chat.",
      drawerTitle: "Conversación con {agent}",
      drawerDescription: "Solo tú puedes leerla.",
      drawerClose: "Cerrar conversación",
      stripResume: "Seguir donde lo dejé",
      stripResumeShort: "Seguir",
      chatFinishToast: "Perfil guardado. ¿Te enseño dónde está cada cosa?",
      chatFinishAction: "Ver tutorial",
    },
    en: {
      title: "Set up your Alter",
      exit: "Exit",
      exitLabel: "Exit and continue later",
      conversation: "View conversation",
      progressLabel: "Interview progress",
      progressRunning: "Interview in progress",
      progressDone: "Interview finished",
      placeholder: "Type your answer",
      voicePlaceholder: "Type or dictate your answer",
      voiceStart: "Answer by voice",
      voiceLine: "Speaking gives far more context. Tell me like you'd tell a colleague.",
      voiceType: "I'd rather type",
      earlier: "See {n} earlier messages",
      echo: "You · {text}",
      echoFailed: "Not sent.",
      echoRetry: "Retry sending",
      typing: "{agent} is writing…",
      endedToast: "The interview has ended. Type /profile any time to start it again.",
      loading: "Loading the interview…",
      waitingHeading: "{agent} is getting ready",
      waitingBody: "This usually takes under a minute. Wait here, or exit and come back later.",
      waitingSlow: "This is taking longer than usual. You can exit; the interview will wait for you.",
      loadError: "Couldn't load the interview.",
      loadRetry: "Reload the interview",
      openChat: "Open the chat",
      unavailable: "{agent} can't answer right now. The chat shows why.",
      offline: "You're offline. Try again when you're back online.",
      completionHeading: "{agent} knows you now",
      completionBodyTour: "Taking you to the chat for a quick look around.",
      completionBody: "Taking you to the chat.",
      completionStatus: "Profile saved. Opening the chat.",
      drawerTitle: "Conversation with {agent}",
      drawerDescription: "Only you can read it.",
      drawerClose: "Close conversation",
      stripResume: "Continue where I left off",
      stripResumeShort: "Continue",
      chatFinishToast: "Profile saved. Want a quick look around?",
      chatFinishAction: "Take the tour",
    },
  };

  it("holds exactly the UI-SPEC rows in both languages", () => {
    expect(STAGE_COPY.es).toEqual(expected.es);
    expect(STAGE_COPY.en).toEqual(expected.en);
    expect(Object.keys(STAGE_COPY.es).sort()).toEqual(Object.keys(STAGE_COPY.en).sort());
  });

  it("has no skip copy and no drawer footer copy (D-16, D-17); Exit stays", () => {
    // No skip label, busy label or toast, and no drawer footer key, in either language.
    for (const lang of ["es", "en"] as const) {
      expect(Object.keys(STAGE_COPY[lang]).filter((key) => /^skip|^drawerOpen/.test(key))).toEqual([]);
    }
    expect(STAGE_COPY.es.exit).toBe("Salir");
    expect(STAGE_COPY.en.exit).toBe("Exit");
  });

  it("no longer carries the removed hero toast", () => {
    const all = [...Object.values(STAGE_COPY.es), ...Object.values(STAGE_COPY.en)].join("\n");
    expect(all).not.toMatch(/está listo\. Empezamos en el chat/);
    expect(all).not.toMatch(/is ready\. Let's start in the chat/);
  });
});

describe("repeatsLead (35-18: a question shows once)", () => {
  it("matches the lead and a card title after normalization", () => {
    expect(repeatsLead("**¿Qué herramientas usas cada día?**", "Qué herramientas usas cada día")).toBe(true);
    expect(repeatsLead("¿Qué herramientas usas cada día?", "qué   HERRAMIENTAS usas\ncada día.")).toBe(true);
    expect(repeatsLead("¡Cuéntame tu rutina!", "Cuéntame tu rutina:")).toBe(true);
    expect(repeatsLead("Which [tool](https://example.com) do you use?", "Which tool do you use")).toBe(true);
    // NFKC: a full-width or compatibility form is the same text.
    expect(repeatsLead("Ｗhich tool?", "Which tool")).toBe(true);
  });

  it("keeps a different question, and never matches empty text", () => {
    expect(repeatsLead("¿Qué herramientas usas?", "¿Con quién trabajas?")).toBe(false);
    expect(repeatsLead("Which tool do you use?", "Which tools do you use?")).toBe(false);
    expect(repeatsLead("", "Which tool?")).toBe(false);
    expect(repeatsLead("Which tool?", "")).toBe(false);
    expect(repeatsLead("¿?", "!")).toBe(false);
  });
});

describe("a /perfil re-run restarts the stage's count (35-18, the onboarding debugger)", () => {
  it("progress counts only from the newest start: the last anchor or the owner's last /perfil", () => {
    const old = [anchor(), agentText("What do you do?"), owner("Accounts."), agentCard("profile")];
    // Re-run: no new anchor, the owner's command starts the count again; the old profile card no longer counts.
    expect(
      stageProgress({
        status: "running",
        messages: ordered([...old, owner("/perfil")]),
        ownerAnswers: 0,
        agentId: AGENT,
        meId: ME,
      }),
    ).toBe(0);
    expect(
      stageProgress({
        status: "running",
        messages: ordered([...old, owner("  /Profile \n")]),
        ownerAnswers: 0,
        agentId: AGENT,
        meId: ME,
      }),
    ).toBe(0);
    // A connect card after the re-run sets its floor again.
    expect(
      stageProgress({
        status: "running",
        messages: ordered([...old, owner("/perfil"), agentCard("connect")]),
        ownerAnswers: 0,
        agentId: AGENT,
        meId: ME,
      }),
    ).toBe(0.25);
    // A later anchor is the newer start; a /perfil before it does not move it back.
    expect(
      stageProgress({
        status: "running",
        messages: ordered([owner("/perfil"), agentCard("profile"), anchor(), agentCard("whatsapp")]),
        ownerAnswers: 0,
        agentId: AGENT,
        meId: ME,
      }),
    ).toBe(0.6);
    // Only the exact command: "/perfil now" is an ordinary answer.
    expect(
      stageProgress({
        status: "running",
        messages: ordered([...old, owner("/perfil now")]),
        ownerAnswers: 0,
        agentId: AGENT,
        meId: ME,
      }),
    ).toBe(0.9);
  });

  it("the view's answers and step start after the re-run too", () => {
    const view = viewOf([
      anchor(),
      agentText("What do you do?"),
      owner("Accounts."),
      agentCard("profile"),
      owner("/perfil"),
      agentText("Let's update your profile. What changed?"),
      owner("New team."),
      agentText("Which team?"),
    ]);
    expect(view.ownerAnswers).toBe(1);
    expect(view.progress).toBeCloseTo(0.25 * 0.2, 10);
    expect(view.lead?.body).toBe("Which team?");
    expect(view.cards).toHaveLength(0);
  });
});

describe("the Spanish start card is the anchor too (35-18, the language fix D-21)", () => {
  const spanishAnchor = (): StageMessage => ({
    id: id(),
    seq,
    authorKind: "agent",
    authorId: AGENT,
    body: onboardingAnchorText("Nova", "es"),
    card: card("generic", { title: ONBOARDING_ANCHOR_TITLES.es }),
  });

  it("starts the window, stays off the step and resets the progress", () => {
    const start = spanishAnchor();
    const view = viewOf([
      agentCard("profile"),
      start,
      agentText("¿Cómo es un día normal de trabajo para ti?"),
    ]);
    expect(view.waiting).toBe(false);
    expect(view.cards).toHaveLength(0);
    expect(view.current.map((m) => m.id)).not.toContain(start.id);
    expect(view.history.map((m) => m.id)).toContain(start.id);
    expect(view.lead?.body).toBe("¿Cómo es un día normal de trabajo para ti?");
    expect(view.progress).toBe(0);
  });

  it("is found by its sentence when the title differs", () => {
    const bodyOnly: StageMessage = {
      ...spanishAnchor(),
      card: card("generic", { title: "Otra cosa" }),
    };
    expect(viewOf([agentCard("whatsapp"), bodyOnly]).progress).toBe(0);
  });
});
