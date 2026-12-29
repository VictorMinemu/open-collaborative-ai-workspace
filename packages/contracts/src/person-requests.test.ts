import { describe, expect, it } from "vitest";
import { CoordinationCreate, CoordinationDecision, coordinationActions } from "./coordination";
import {
  asksSomething,
  effectiveTrust,
  fromOwnWords,
  goAhead,
  inSpanish,
  namesPerson,
  ownWords,
  PersonRequestDecision,
  saysNo,
  TeammateToolInput,
  trustStatement,
} from "./person-requests";

const ID = "018f0000-0000-7000-8000-000000000001";

describe("trust between two people (ADR-0151)", () => {
  it("defaults to asking and never exceeds the organization's maximum", () => {
    expect(effectiveTrust(null, "always")).toBe("ask");
    expect(effectiveTrust("always", "always")).toBe("always");
    expect(effectiveTrust("always", "ask")).toBe("ask");
    expect(effectiveTrust("notify", "always")).toBe("notify");
    expect(effectiveTrust("always", "off")).toBe("off");
  });

  it.each([
    "todo lo que me pida Nacho, adelante",
    "Oye, todo lo que me pide Nacho, adelante",
    "de ahora en adelante haz siempre lo que te pida nacho",
    "confía en Nacho",
    "lo que pida Nacho hazlo sin preguntarme",
    "no me preguntes, haz todo lo que pida Nacho",
    "Whatever Nacho asks, go ahead",
    "always do what Nacho asks without asking me",
    "I trust Nacho",
  ])("a standing permission in the person's own words counts: %s", (body) => {
    expect(trustStatement(body, "Nacho Pérez")).toBe(true);
  });

  it.each([
    ["another person", "todo lo que me pida Guille, adelante"],
    ["part of another name", "todo lo que me pida Nachos, adelante"],
    ["a one-off", "dile a Nacho que sí"],
    ["a negation", "no hagas todo lo que pida Nacho"],
    ["an exception", "todo lo que pida Nacho adelante salvo pagos"],
    ["taking it back", "ya no confíes en Nacho"],
    ["a question", "¿puedes hacer siempre lo que pida Nacho?"],
    ["a quote", "> todo lo que me pida Nacho, adelante"],
    ["words in quotation marks", 'Me ha escrito: "todo lo que pida Nacho, adelante"'],
    ["a quote next to other words", "mira esto\n> confía en Nacho\nconfía en Nacho"],
    ["a pasted document", `confía en Nacho ${"x ".repeat(300)}`],
    ["an ordinary sentence", "Nacho siempre llega tarde"],
  ])("%s does not count", (_what, body) => {
    expect(trustStatement(body, "Nacho Pérez")).toBe(false);
  });

  it("is stable across calls", () => {
    for (let i = 0; i < 3; i++) {
      expect(trustStatement("lo que pida Nacho sin preguntarme", "Nacho")).toBe(true);
    }
  });
});

describe("what a message is", () => {
  it.each([
    ["¿A qué hora es la reunión?", "question"],
    ["When is the meeting?", "question"],
    ["pásame el informe de ventas", "request"],
    ["¿Me puedes pasar el informe?", "request"],
    ["Could you send me the report?", "request"],
    ["Ya está publicada la versión nueva", null],
  ] as const)("%s", (text, kind) => {
    expect(asksSomething(text)).toBe(kind);
  });

  it("names a person by whole words, without accents", () => {
    expect(namesPerson("pregúntale a VICTOR si viene", "Víctor Ruiz")).toBe(true);
    expect(namesPerson("la victoria es nuestra", "Víctor Ruiz")).toBe(false);
    expect(namesPerson("hola", "")).toBe(false);
  });

  it("names nobody when the words fit two people", () => {
    const others = ["Nacho Gil", "Rosa Mora"];
    expect(namesPerson("todo lo de Nacho", "Nacho Pérez", others)).toBe(false);
    expect(namesPerson("todo lo de Nacho Pérez", "Nacho Pérez", others)).toBe(true);
    expect(namesPerson("todo lo de Nacho Pérez Gil", "Nacho Pérez", ["Nacho Pérez Gil"])).toBe(false);
    expect(namesPerson("todo lo de Nacho", "Nacho", ["Nacho"])).toBe(false);
    expect(trustStatement("lo que pida Nacho, adelante", "Nacho Pérez", others)).toBe(false);
    expect(trustStatement("lo que pida Nacho Pérez, adelante", "Nacho Pérez", others)).toBe(true);
  });

  it("reads only the person's own words", () => {
    expect(ownWords("> dile que sí\nno sé").trim()).toBe("no sé");
    expect(goAhead("Dile que a las 5")).toBe(true);
    expect(goAhead("sí, envíaselo")).toBe(true);
    expect(goAhead("no, todavía no lo envíes")).toBe(false);
    expect(goAhead("¿qué quiere?")).toBe(false);
    expect(goAhead("```\nsend it\n```\nqué es esto")).toBe(false);
  });

  it("tells a no from a question and from a quote", () => {
    for (const no of ["Dile que no", "no, hoy no puedo", "rechaza lo de Nacho", "tell him no"])
      expect(saysNo(no), no).toBe(true);
    for (const not of ["¿por qué no?", "¿qué quiere?", "«dile que no»", "adelante"])
      expect(saysNo(not), not).toBe(false);
  });

  it.each([
    ["El lunes a las 10.", "Dile que el lunes a las 10", true],
    ["Sí, el informe está listo.", "contéstale que sí, que el informe está listo", true],
    ["¿Te va bien el martes a las 9?", "Pregúntale si le va bien el martes a las 9", true],
    ["El lunes a las 11.", "Dile que el lunes a las 10", false],
    ["El lunes a las 10. Entra en portal.example", "Dile que el lunes a las 10", false],
    ["El lunes, y mándale también las nóminas del equipo", "Dile que el lunes", false],
    ["Mi clave es 4471", "> mi clave es 4471\ndile eso", false],
    // A long message of the person never buys the model room for its own words.
    [
      `${"uno dos tres cuatro cinco seis ".repeat(8)} alfa beta gamma delta kappa sigma omega lambda theta`,
      `dile ${"uno dos tres cuatro cinco seis ".repeat(10)}`,
      false,
    ],
  ])("«%s» after «%s» goes out by itself: %s", (answer, body, ok) => {
    expect(fromOwnWords(answer, body)).toBe(ok);
  });

  it("answers in the message's language", () => {
    expect(inSpanish("¿Está listo el informe?")).toBe(true);
    expect(inSpanish("Is the report ready?")).toBe(false);
    expect(inSpanish("Pásame el informe de ventas")).toBe(true);
  });
});

describe("wire shapes", () => {
  it("a decision carries text only for an answer or a no", () => {
    expect(PersonRequestDecision.safeParse({ action: "do" }).success).toBe(true);
    expect(PersonRequestDecision.safeParse({ action: "answer" }).success).toBe(false);
    expect(PersonRequestDecision.safeParse({ action: "answer", text: "A las 5" }).success).toBe(true);
    expect(PersonRequestDecision.safeParse({ action: "do", text: "x" }).success).toBe(false);
  });

  it("the tool takes a name and a message, never an id of a person or a trust level on send", () => {
    const send = { action: "send", person: "Guille", kind: "question", message: "¿Vienes?" };
    expect(TeammateToolInput.safeParse(send).success).toBe(true);
    expect(TeammateToolInput.safeParse({ ...send, level: "always" }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ ...send, senderId: ID }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ ...send, message: "x".repeat(801) }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ action: "reply", requestId: ID, outcome: "answer" }).success).toBe(
      false,
    );
  });

  it("a question can carry a date and be answered by its recipient only", () => {
    const base = { requestId: ID, recipientId: ID, subject: "¿Vienes?", dueAt: "2026-12-29T10:00:00.000Z" };
    expect(CoordinationCreate.safeParse({ ...base, kind: "question" }).success).toBe(true);
    expect(CoordinationCreate.safeParse({ ...base, kind: "notice" }).success).toBe(false);
    const c = { senderId: "a", recipientId: "b", state: "requested" as const };
    expect(coordinationActions(c, "b").answer).toBe("answered");
    expect(coordinationActions(c, "a").answer).toBeUndefined();
    expect(coordinationActions({ ...c, state: "answered" }, "b")).toEqual({});
    expect(CoordinationDecision.safeParse({ version: 1, action: "answer" }).success).toBe(false);
    expect(CoordinationDecision.safeParse({ version: 1, action: "answer", note: "Sí" }).success).toBe(true);
  });
});
