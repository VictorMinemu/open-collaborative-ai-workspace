import { describe, expect, it } from "vitest";
import {
  SEND_CHECK_MISSING,
  SendCheckVerdict,
  START_CHECK_REASONS,
  StartCheckInput,
  StartCheckVerdict,
  startCheckNotice,
} from "./index";

describe("the answer about a person's words (ADR-0181)", () => {
  it("is clear with nothing missing, or unclear with what is", () => {
    expect(StartCheckVerdict.safeParse({ verdict: "clear", missing: [] }).success).toBe(true);
    expect(StartCheckVerdict.safeParse({ verdict: "unclear", missing: ["device"] }).success).toBe(true);
    for (const bad of [
      { verdict: "clear", missing: ["order"] },
      { verdict: "unclear", missing: [] },
      { verdict: "clear" },
      { verdict: "clear", missing: [], reason: "they said so" },
      { verdict: "yes", missing: [] },
      { verdict: "unclear", missing: ["everything"] },
    ])
      expect(StartCheckVerdict.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("has a sentence for the card whatever is missing, and none when nothing is", () => {
    expect(startCheckNotice([])).toBeNull();
    for (const reason of START_CHECK_REASONS) expect(startCheckNotice([reason])).toMatch(/\.$/u);
    expect(startCheckNotice(["order", "project"])).toBe(
      "Your messages do not make clear the project and the whole order. Check it before you start.",
    );
    expect(startCheckNotice(["project", "unchecked"])).toContain("could not check");
  });

  it("takes no field for tool results or other outside content", () => {
    const input = {
      person: [{ how: "wrote", text: "go" }],
      card: "none",
      untrusted: {
        shown_to_person: [],
        proposed: { project: "a", device: "b", runtime: "c", order: "d" },
        other_projects: [],
      },
    };
    expect(StartCheckInput.safeParse(input).success).toBe(true);
    expect(StartCheckInput.safeParse({ ...input, page: "text" }).success).toBe(false);
    expect(StartCheckInput.safeParse({ ...input, person: [] }).success).toBe(false);
  });
});

describe("the answer about a WhatsApp asked for in words (ADR-0202)", () => {
  const send = {
    person: [{ how: "wrote", text: "dile a Bea que llego tarde" }],
    card: "none",
    untrusted: {
      shown_to_person: [],
      proposed: { action: "send_whatsapp", chat: "Bea Ruiz", group: false, text: "Llego tarde." },
    },
  };

  it("reads a send beside a session, with the chat and the whole text as untrusted data", () => {
    expect(StartCheckInput.safeParse(send).success).toBe(true);
    const text = "x".repeat(4_096);
    const whole = {
      ...send,
      untrusted: { ...send.untrusted, proposed: { ...send.untrusted.proposed, text } },
    };
    expect(StartCheckInput.safeParse(whole).success).toBe(true);
    for (const bad of [
      { ...send, untrusted: { ...send.untrusted, other_projects: [] } },
      { ...send, untrusted: { ...send.untrusted, proposed: { ...send.untrusted.proposed, cut: true } } },
      {
        ...send,
        untrusted: { ...send.untrusted, proposed: { ...send.untrusted.proposed, text: "x".repeat(4_097) } },
      },
      {
        ...send,
        untrusted: { ...send.untrusted, proposed: { ...send.untrusted.proposed, messages: ["hi"] } },
      },
    ])
      expect(StartCheckInput.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
  });

  it("leaves open only the request, the chat or the text", () => {
    expect(SEND_CHECK_MISSING).toEqual(["request", "chat", "text"]);
    expect(SendCheckVerdict.safeParse({ verdict: "unclear", missing: ["chat", "text"] }).success).toBe(true);
    expect(SendCheckVerdict.safeParse({ verdict: "unclear", missing: ["project"] }).success).toBe(false);
    expect(SendCheckVerdict.safeParse({ verdict: "clear", missing: [] }).success).toBe(true);
    for (const reason of ["chat", "text"] as const) expect(START_CHECK_REASONS).toContain(reason);
  });

  it("words the card for a send", () => {
    expect(startCheckNotice(["chat"], "send")).toBe(
      "Your messages do not make clear the chat to send it to. Check it before you send.",
    );
    expect(startCheckNotice(["text", "request"], "send")).toBe(
      "Your messages do not make clear that you want it sent now and the whole text. Check it before you send.",
    );
    expect(startCheckNotice(["unchecked"], "send")).toContain("could not check");
    expect(startCheckNotice(["order"])).toContain("the whole order");
  });
});
