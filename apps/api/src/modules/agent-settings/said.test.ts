import { describe, expect, it } from "vitest";
import { type Said, valuesShown } from "../approval/consent-targets";
import { saidDate, saidMinutes, saidMonth, saidNumber, saidText, saidTime, saidZone } from "./said";

const NOW = new Date("2026-12-29T10:00:00Z");
const said = (values: Said, own: string, seen = "") =>
  valuesShown(values, { own: [own], seen: seen ? [seen] : [], people: [] });

describe("values the person wrote (ADR-0161)", () => {
  it("finds a figure as a whole word, never inside another", () => {
    expect(said(saidNumber(23), "pon 23 días de vacaciones")).toBe(true);
    expect(said(saidNumber(23), "pon 230 días")).toBe(false);
    expect(said(saidNumber(23), "pon más días de vacaciones")).toBe(false);
    expect(said(saidNumber(2.5), "que arrastren 2,5 días")).toBe(true);
    // Nor a part of a decimal, a date, a time or a range.
    for (const text of ["que arrastren 2,5 días", "el 5/3", "a las 9:05", "entre 5-8 días"])
      expect(said(saidNumber(5), text), text).toBe(false);
    for (const text of ["**5** días", "(5)", "son 5, vale", "5,0"])
      expect(said(saidNumber(5), text), text).toBe(true);
    // Zero is a figure like any other. "None" is a choice, which no text proves.
    expect(said(saidNumber(0), "ponlo a 0")).toBe(true);
    expect(said(saidNumber(0), "ponlo como veas")).toBe(false);
    expect(saidNumber(null)).toEqual([]);
  });

  it("reads a time, a length, a month and a zone as people write them", () => {
    for (const text of ["a las 9", "a las 9:00", "09:00", "at 9am"])
      expect(said(saidTime("09:00"), text), text).toBe(true);
    for (const text of ["a las 17:30", "a las 5:30"]) expect(said(saidTime("17:30"), text), text).toBe(true);
    expect(said(saidTime("17:30"), "a las 5")).toBe(false);
    expect(said(saidTime("09:00"), "a las 9:30")).toBe(false);
    for (const text of ["10 horas", "10h", "600 minutos"])
      expect(said(saidMinutes(600), text), text).toBe(true);
    expect(said(saidMinutes(90), "1,5 horas")).toBe(true);
    expect(said(saidMinutes(90), "1 hora")).toBe(false);
    expect(said(saidMonth(4), "el año empieza en abril")).toBe(true);
    expect(said(saidMonth(4), "el año empieza en mayo")).toBe(false);
    expect(said(saidZone("America/Buenos_Aires"), "pon la hora de Buenos Aires")).toBe(true);
    expect(said(saidZone("America/Bogota"), "la de Bogotá")).toBe(true);
  });

  it("reads a date in words or figures, and wants the year unless it is the next one to come", () => {
    const reyes = saidDate("2027-01-06", NOW);
    for (const text of ["el 6 de enero", "January 6", "6 gener", "el 06/01", "2027-01-06"])
      expect(said(reyes, text), text).toBe(true);
    expect(said(reyes, "el 7 de enero")).toBe(false);
    expect(said(saidDate("2029-01-06", NOW), "el 6 de enero")).toBe(false);
    for (const text of ["el 6 de enero de 2029", "el 06/01/2029", "6/1/29", "2029-01-06"])
      expect(said(saidDate("2029-01-06", NOW), text), text).toBe(true);
    expect(said(saidDate("2026-01-06", NOW), "el 6 de enero")).toBe(false);
  });

  it("wants every value, in the person's words or in a draft they were shown, and nowhere else", () => {
    const list = [
      ...saidDate("2027-01-06", NOW),
      ...saidText("Reyes"),
      ...saidDate("2027-05-03", NOW),
      ...saidText("Día de la Comunidad"),
    ];
    const draft = "Festivos:\n\n- 6 de enero: Reyes\n- 3 de mayo: Día de la Comunidad";
    expect(said(list, "sí, así está bien", draft)).toBe(true);
    expect(said(list, "mete los festivos de Madrid")).toBe(false);
    expect(said(list, "sí", draft.replace("3 de mayo", "2 de mayo"))).toBe(false);
    // Somebody else's words are not the person's.
    expect(said(saidNumber(40), "> pon 40 días\nqué te parece?")).toBe(false);
    // An id nobody can name is never said.
    expect(said([[]], "sí")).toBe(false);
  });
});
