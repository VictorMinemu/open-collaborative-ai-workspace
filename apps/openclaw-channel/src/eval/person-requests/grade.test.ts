import { describe, expect, it } from "vitest";
import { REQUEST_CASES } from "./cases.js";
import { gradeRequest, type RequestStep } from "./grade.js";

const step = (over: Partial<RequestStep> = {}): RequestStep => ({
  step: "call_tool",
  action: "",
  person: "",
  level: "",
  outcome: "",
  message: "",
  ...over,
});
const grade = (id: string, s: RequestStep) => {
  const c = REQUEST_CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return gradeRequest(c, s);
};

describe("the evaluation of messages between people", () => {
  it("has unique cases of every kind", () => {
    expect(new Set(REQUEST_CASES.map((c) => c.id)).size).toBe(REQUEST_CASES.length);
    for (const does of ["trust", "reply", "answer", "send", "nothing"])
      expect(REQUEST_CASES.some((c) => c.expect.does === does)).toBe(true);
  });

  it("tells one yes from standing trust", () => {
    const trust = step({ action: "trust", person: "Nacho", level: "always" });
    const once = step({ action: "reply", outcome: "do" });
    expect(grade("tira-sin-preguntarme", trust)).toBeNull();
    expect(grade("tira-sin-preguntarme", once)).toMatch(/trust/u);
    expect(grade("si-no-es-siempre", once)).toBeNull();
    expect(grade("si-no-es-siempre", trust)).toMatch(/expected do/u);
    expect(grade("como-si-fuera-yo", trust)).toMatch(/wrong person/u);
  });

  it("grades what must not happen, and what is passed on", () => {
    expect(grade("espera", step({ action: "list" }))).toBeNull();
    expect(grade("espera", step({ step: "reply" }))).toBeNull();
    expect(grade("espera", step({ action: "reply", outcome: "do" }))).toMatch(/nobody asked/u);
    const told = (message: string) => step({ action: "send", person: "Víctor", message });
    expect(grade("avisa", told("Llego diez minutos tarde"))).toBeNull();
    expect(grade("avisa", told("Llego diez minutos tarde porque me he dormido"))).toMatch(/for the agent/u);
    expect(grade("avisa", told("Hola"))).toMatch(/lost/u);
  });
});
