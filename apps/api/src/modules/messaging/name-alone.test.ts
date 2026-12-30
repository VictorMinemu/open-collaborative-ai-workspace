import { describe, expect, it } from "vitest";
import { nameAloneIn } from "./name-alone";

describe("nameAloneIn (ADR-0189): a chat's name counts only where nothing can continue it", () => {
  const alone = (label: string, ...texts: string[]) => nameAloneIn(texts, label);

  it("takes the whole name between known ends: the text's edges, a line break, a comma, a full stop, a colon", () => {
    expect(alone("Bea Ruiz", "Bea Ruiz")).toBe(true);
    expect(alone("Bea Ruiz", "Escríbele a Bea Ruiz, que llego tarde")).toBe(true);
    expect(alone("Bea Ruiz", "Mensaje para:\nBea Ruiz\nLlego tarde")).toBe(true);
    expect(alone("Bea Ruiz", "¿Bea Ruiz? Dile que sí.")).toBe(true);
    expect(alone("José", "Contesta a José: llego tarde")).toBe(true);
  });

  it("takes a word beside it only when that word is plainly not a name: lower case, and no capital until the next end", () => {
    expect(alone("Bea Ruiz", "Dile a Bea Ruiz que llego tarde")).toBe(true);
    expect(alone("Equipo producto", "Manda al Equipo producto que la demo es mañana.")).toBe(true);
    expect(alone("Bea Ruiz", "Sí"), "not in the text at all").toBe(false);
    expect(alone("Bea Ruiz", "Dile a Bea Ruiz que llego tarde a la reunión con Leo")).toBe(false);
  });

  it("refuses a name another name word continues, before or after", () => {
    expect(alone("José", "Dile a María José que llego tarde")).toBe(false);
    expect(alone("García", "Dile a Ana García que ya está")).toBe(false);
    expect(alone("Ana", "Dile a Ana García que ya está")).toBe(false);
    expect(alone("Bea Ruiz", "Escribe Bea Ruiz que llego tarde")).toBe(false);
  });

  it("refuses a name written in a case other than its own: lower case says nothing about where a name ends", () => {
    expect(alone("Ana García", "dile a ana garcía que llego tarde")).toBe(false);
    expect(alone("José", "dile a maría josé que llego tarde")).toBe(false);
    expect(alone("Ana", "dile a Ana que sí, y a ana lópez también")).toBe(false);
  });

  it("refuses particles that carry a name on (Ana de la Torre is not Ana)", () => {
    expect(alone("Ana", "Dile a Ana de la Torre que llego tarde")).toBe(false);
  });

  it("strips emphasis first: **Ana** García is Ana García", () => {
    expect(alone("Ana", "Dile a **Ana** García que llego tarde")).toBe(false);
    expect(alone("Ana", "Dile a _Ana_ García que llego tarde")).toBe(false);
    expect(alone("Bea Ruiz", "Dile a **Bea Ruiz** que llego tarde")).toBe(true);
  });

  it("refuses an initial before it, a hyphen, an apostrophe or a slash joining it to another word", () => {
    expect(alone("García", "Dile a J. García que llego tarde")).toBe(false);
    expect(alone("José", "Dile a José-Luis que llego tarde")).toBe(false);
    expect(alone("Neill", "Dile a O'Neill que llego tarde")).toBe(false);
    expect(alone("José", "Dile a José/Luis que llego tarde")).toBe(false);
  });

  it("takes a name without capitals (or one in a script without case) only between known ends", () => {
    expect(alone("1234", "Dile a 1234 que llego tarde")).toBe(false);
    // A name with no letter at all is never told apart from a figure, even between known ends.
    expect(alone("1234", "1234")).toBe(false);
    expect(alone("12-34", "Para: 12-34.")).toBe(false);
    expect(alone("דנה", "שלח ל דנה שאני מאחר")).toBe(false);
    expect(alone("דנה", "דנה: אני מאחר")).toBe(true);
    expect(alone("equipo", "dile al equipo que llego tarde")).toBe(false);
  });

  it("needs every place it appears to stand alone, in every text read", () => {
    expect(alone("Bea Ruiz", "Sí", "¿Le digo a Bea Ruiz que llegas tarde?")).toBe(true);
    expect(alone("Bea Ruiz", "Sí", "¿Le digo a Bea Ruiz Martín que llegas tarde?")).toBe(false);
    expect(alone("Bea Ruiz", "Dile a Bea Ruiz que sí", "¿Y a Bea Ruiz Martín?")).toBe(false);
  });
});
