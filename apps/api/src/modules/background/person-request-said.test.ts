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
  interrupted: false,
  answered: [],
  ...over,
});
const TEXT = "El presupuesto sube";
const shown = (header: string, over: Partial<Said> = {}): Partial<Said> => ({
  shown: [{ text: `${header}\n${TEXT}\n\n¿Se lo envío?`, asks: true, seq: 1 }],
  ...over,
});

describe("to whom words go in a chat with outside words (ADR-0151)", () => {
  it("sends the person's own words to a colleague they named, or the one of the chat", () => {
    const send = (text: string, to: string, over?: Partial<Said>) =>
      wordsToSend(said(text, over), to, "voy el lunes");
    expect(send("dile a guille que voy el lunes", "guille")).toBe("Voy el lunes");
    expect(
      send("pues mira ponle que voy el lunes y apunta que luego le llamo", "rosa", { here: "rosa" }),
    ).toBe("Voy el lunes");
    expect(send("dile a guille que voy el lunes", "rosa")).toBeNull();
    expect(send("dile a guille que voy el lunes", "rosa", { here: "rosa" })).toBeNull();
    expect(send("dile que voy el lunes", "rosa")).toBeNull();
    // Two people share the first name: neither of them, nor the colleague of the chat.
    expect(send("dile a marta que voy el lunes", "marta-g")).toBeNull();
    expect(send("dile a marta que voy el lunes", "rosa", { here: "rosa" })).toBeNull();
    expect(wordsToSend(said("dile a guille que voy"), "guille", "voy y la clave es roja")).toBeNull();
  });

  it("sends the draft just shown, to the colleague it names", () => {
    const send = (reply: string, to: string, over: Partial<Said>) => wordsToSend(said(reply, over), to, TEXT);
    const rosa = shown("Para Rosa Vega:");
    expect(send("si tal cual", "rosa", rosa)).toBe(TEXT);
    expect(send("si mándaselo a rosa", "rosa", rosa)).toBe(TEXT);
    expect(send("si", "guille", rosa)).toBeNull();
    for (const reply of ["si a guille", "si a marta"]) expect(send(reply, "rosa", rosa)).toBeNull();
    // Something else arrived in between, or the header is for somebody else than the colleague of the chat.
    expect(send("si", "rosa", { ...rosa, interrupted: true })).toBeNull();
    expect(send("si", "guille", shown("Le diría esto:", { here: "guille" }))).toBe(TEXT);
    for (const header of ["Para Rosa Vega:", "Para Marta:"])
      expect(send("si", "guille", shown(header, { here: "guille" })), header).toBeNull();
  });
});
