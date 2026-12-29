import { describe, expect, it } from "vitest";
import { plainLine, returnText, runEventId } from "./person-request-run";

const about = { name: "Alex Kim", subject: "¿A qué hora llega el tren?" };
const row = { phase: "answered", answer: "A las diez.", answeredBy: "agent" } as const;

describe("what the asker reads", () => {
  it("says who answered, in the language it was asked in", () => {
    expect(returnText(row, about)).toBe(
      "**El agente de Alex Kim** contesta a «¿A qué hora llega el tren?»:\n\nA las diez.",
    );
    expect(returnText({ ...row, answeredBy: "person" }, { ...about, subject: "When is the train?" })).toBe(
      "**Alex Kim** answered “When is the train?”:\n\nA las diez.",
    );
    expect(returnText({ phase: "declined", answer: null, answeredBy: null }, about)).toContain(
      "ha dicho que no",
    );
  });

  it("gives no reason while it waits, and nothing for a request that was withdrawn", () => {
    for (const phase of ["waiting", "review", "approval"] as const)
      expect(returnText({ phase, answer: "borrador", answeredBy: "agent" }, about)).toBe(
        "**Alex Kim** tiene que contestar en persona a «¿A qué hora llega el tren?». Te aviso aquí cuando lo haga.",
      );
    expect(returnText({ phase: "withdrawn", answer: null, answeredBy: null }, about)).toBeNull();
  });

  it("lets a name or a subject carry no formatting, link or line of its own", () => {
    expect(plainLine("**Ana**\n[x](https://evil.example)", 80)).toBe("Ana xhttps://evil.example");
    expect(plainLine("a".repeat(200), 10)).toHaveLength(10);
  });
});

it("a run's event id is stable, distinct per run and a valid version 8 UUID", () => {
  const id = "0190b000-0000-7000-8000-000000000002";
  expect(runEventId(id, 1)).toBe(runEventId(id, 1));
  expect(runEventId(id, 1)).not.toBe(runEventId(id, 2));
  expect(runEventId(id, 1)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});
