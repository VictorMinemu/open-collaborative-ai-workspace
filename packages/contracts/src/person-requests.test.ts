import { describe, expect, it } from "vitest";
import { CoordinationCreate, CoordinationDecision, coordinationActions } from "./coordination";
import {
  asksSomething,
  effectiveTrust,
  inSpanish,
  namedIn,
  namesUnclear,
  ownWords,
  PersonRequestDecision,
  TeammateToolInput,
} from "./person-requests";

const ID = "018f0000-0000-7000-8000-000000000001";
const person = (displayName: string) => ({ displayName });
const names = (text: string, ...people: string[]) =>
  [...namedIn(text, people.map(person))].map((p) => p.displayName);

describe("trust between two people (ADR-0151)", () => {
  it("defaults to asking and never exceeds the organization's maximum", () => {
    expect(effectiveTrust(null, "always")).toBe("ask");
    expect(effectiveTrust("always", "always")).toBe("always");
    expect(effectiveTrust("always", "ask")).toBe("ask");
    expect(effectiveTrust("notify", "always")).toBe("notify");
    expect(effectiveTrust("always", "off")).toBe("off");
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

  it("names a person by whole words, without minding capitals or accents", () => {
    expect(names("preguntale a VICTOR si viene", "Víctor Ruiz")).toEqual(["Víctor Ruiz"]);
    expect(names("vale y a lo que me pida nacho tú tira sin preguntarme", "Nacho Pérez")).toEqual([
      "Nacho Pérez",
    ]);
    expect(names("la victoria es nuestra", "Víctor Ruiz")).toEqual([]);
    expect(names("hola", "")).toEqual([]);
    expect(names("dile a nacho y a rosa que sí", "Nacho Pérez", "Rosa Gil", "Ana Mora")).toEqual([
      "Nacho Pérez",
      "Rosa Gil",
    ]);
  });

  it("takes the start of a first name, when it fits one person", () => {
    expect(names("pregúntale a guille si viene", "Guillermo Soto")).toEqual(["Guillermo Soto"]);
    expect(names("pregúntale a guille si viene", "Guillermo Soto", "Guillermina Paz")).toEqual([]);
    expect(names("pregúntale a guille si viene", "Guillermo Soto", "Ana Guillén")).toEqual([]);
    // Too short to say anybody, or the start of a surname.
    expect(names("dile a gui que sí", "Guillermo Soto")).toEqual([]);
    expect(names("dile a soto que sí", "Guillermo Soto")).toEqual([]);
    // The whole word wins over the start of another.
    expect(names("dile a rosa que sí", "Rosa Gil", "Rosalía Paz")).toEqual(["Rosa Gil"]);
  });

  it("names nobody when the words fit two people", () => {
    expect(names("todo lo de Nacho", "Nacho Pérez", "Nacho Gil")).toEqual([]);
    expect(names("todo lo de nacho pérez", "Nacho Pérez", "Nacho Gil")).toEqual(["Nacho Pérez"]);
    expect(names("todo lo de Nacho Pérez Gil", "Nacho Pérez", "Nacho Pérez Gil")).toEqual([
      "Nacho Pérez Gil",
    ]);
    expect(names("todo lo de Nacho", "Nacho", "Nacho")).toEqual([]);
    expect(names("todo lo de Sam Lee", "Lee Wong", "Sam Lee")).toEqual(["Sam Lee"]);
    expect(names("todo lo de Juan Carlos", "Carlos Ruiz", "Juan Carlos Gil")).toEqual(["Juan Carlos Gil"]);
    expect(names("todo lo de Carlos Ruiz", "Carlos Ruiz", "Juan Carlos Gil")).toEqual(["Carlos Ruiz"]);
  });

  it("is never named by an everyday word, whoever took it as their name", () => {
    for (const [text, name] of [
      ["vale, hazlo", "Vale Mora"],
      ["mira, dile que sí", "Miranda Mora"],
      ["confío en mi abogado", "Mi Abogado"],
      ["confío en tu criterio", "Tu Criterio"],
      ["sí, adelante", "Adelante"],
      ["ok gracias", "Gracias Gil"],
    ] as const)
      expect(names(text, name), text).toEqual([]);
    expect(names("dile a Vale Mora que sí", "Vale Mora")).toEqual(["Vale Mora"]);
  });

  it("reads only the person's own words", () => {
    expect(ownWords("> dile que sí\nno sé").trim()).toBe("no sé");
  });

  it("reads a long message in little time, in a company of a thousand", () => {
    const people = Array.from({ length: 1_000 }, (_, i) => person(`Nombre${i} Apellido${i}`));
    const start = performance.now();
    for (const body of ["\n".repeat(40_000), "dile ".repeat(8_000), "1.".repeat(20_000)]) {
      ownWords(body);
      namedIn(body, people);
    }
    expect(namedIn("dile a nombre7 que sí", people).size).toBe(1);
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("knows when a name fits two people", () => {
    const two = ["Marta Gil", "Marta Ruiz", "Sam Soto"].map(person);
    expect(namesUnclear("a lo que pida marta adelante y a sam no", two)).toBe(true);
    expect(namesUnclear("a lo que pida Marta Gil adelante", two)).toBe(false);
    expect(namesUnclear("dile a sam que voy", two)).toBe(false);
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
    expect(PersonRequestDecision.safeParse({ action: "send" }).success).toBe(false);
    expect(PersonRequestDecision.safeParse({ action: "send", text: "A las 5" }).success).toBe(true);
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
