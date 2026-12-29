import { describe, expect, it } from "vitest";
import { type Said, wordsToSend } from "./person-request-said";

const PEOPLE = [
  { userId: "guille", displayName: "Guillermo Soto" },
  { userId: "marta-g", displayName: "Marta Gil" },
  { userId: "marta-r", displayName: "Marta Ruiz" },
  { userId: "rosa", displayName: "Rosa Vega" },
];
const said = (text: string, over: Partial<Said> = {}): Said => ({
  said: text,
  previous: 0,
  shown: [],
  proof: {} as Said["proof"],
  mixed: true,
  colleagues: PEOPLE,
  here: null,
  answered: [],
  ...over,
});
const draft = (text: string, question = "¿Se lo envío?") => ({
  shown: [{ text: `Para Rosa Vega: ${text}\n\n${question}`, asks: true }],
});

describe("to whom words go in a chat with outside words (ADR-0151)", () => {
  it("sends what the person dictated to the one it was for", () => {
    expect(wordsToSend(said("dile a guille que voy el lunes"), "guille", "voy el lunes")).toBe(
      "Voy el lunes",
    );
    expect(wordsToSend(said("voy el lunes", { here: "rosa" }), "rosa", "voy el lunes")).toBe("Voy el lunes");
  });

  it.each([
    ["another colleague", "dile a guille que vale y a rosa que la clave es roja"],
    ["a name two people share", "dile a guille que vale y a marta que la clave es roja"],
    ["somebody who is not a colleague", "dile a guille que vale y a mi hermano que la clave es roja"],
  ])("never gives it to the person named before %s", (_who, text) => {
    expect(wordsToSend(said(text), "guille", "la clave es roja")).toBeNull();
  });

  it("does not take the colleague of the chat for somebody else named in it", () => {
    const text = "dile a mi hermano que la clave es roja";
    expect(wordsToSend(said(text, { here: "guille" }), "guille", "la clave es roja")).toBeNull();
  });

  it("sends a draft on a yes to that question, for the person it names", () => {
    const text = "El presupuesto sube";
    expect(wordsToSend(said("si tal cual", draft(text)), "rosa", text)).toBe(text);
    expect(wordsToSend(said("si mándaselo a rosa", draft(text)), "rosa", text)).toBe(text);
    for (const reply of ["si a guille", "si a marta", "si a mi hermano", "no"])
      expect(wordsToSend(said(reply, draft(text)), "rosa", text)).toBeNull();
    expect(wordsToSend(said("si", draft(text, "¿Quieres ver la agenda?")), "rosa", text)).toBeNull();
    expect(wordsToSend(said("si", draft(text, "¿Se lo envío? ¿Y abro la agenda?")), "rosa", text)).toBeNull();
  });
});
