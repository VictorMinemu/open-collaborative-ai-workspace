import { PickCheckInput, type StartCheckInput } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { checkDigest, type JudgedSend, pickOf, startInputDigest } from "./start-check";

// ADR-0202, the second question: which chat of a list the person's words mean, never told which one was chosen.
const input: StartCheckInput = {
  person: [{ how: "wrote", text: "Dile a Ana García que llego tarde" }],
  card: "none",
  untrusted: {
    shown_to_person: [{ after: 0, text: "Hola" }],
    proposed: { action: "send_whatsapp", chat: "Ana García", group: false, text: "canary-pick Llego tarde." },
  },
};
const send = (strong: string[], weak: string[] = []): JudgedSend => ({
  kind: "whatsapp",
  chat: "Ana García",
  group: false,
  text: "canary-pick Llego tarde.",
  shownWhole: true,
  strong,
  weak,
});
const seed = (i: number) => `${i}`.padStart(64, "a");

describe("pickOf (ADR-0202)", () => {
  it("is not asked when no other chat shares a word", () => {
    expect(pickOf(input, send([]), seed(1))).toBeUndefined();
  });

  it("lists the chosen chat among the others, says nothing of which one it is or what would be sent", () => {
    const pick = pickOf(input, send(["Ana"], ["Luis García"]), seed(1));
    if (!pick) throw new Error("no pick");
    const parsed = PickCheckInput.parse(pick.input);
    expect(parsed.untrusted.chats.map((c) => c.n)).toEqual([1, 2, 3]);
    expect(parsed.untrusted.chats.map((c) => c.name).sort()).toEqual(["Ana", "Ana García", "Luis García"]);
    expect(parsed.untrusted.chats[pick.chosen - 1]?.name).toBe("Ana García");
    expect(parsed.person).toEqual(input.person);
    expect(parsed.untrusted.shown_to_person).toEqual(input.untrusted.shown_to_person);
    const json = JSON.stringify(pick.input);
    expect(json).not.toMatch(/canary-pick|proposed|chosen|send_whatsapp/u);
  });

  it("orders the list by the action: the same for a retry, and the chosen chat anywhere in it", () => {
    const action = send(["Ana", "Ana López"], ["Luis García", "Eva García"]);
    expect(pickOf(input, action, seed(1))).toEqual(pickOf(input, action, seed(1)));
    const places = new Set(Array.from({ length: 24 }, (_, i) => pickOf(input, action, seed(i))?.chosen));
    expect(places.size).toBeGreaterThan(2);
    const orders = new Set(
      Array.from({ length: 24 }, (_, i) =>
        pickOf(input, action, seed(i))
          ?.input.untrusted.chats.map((c) => c.name)
          .join("|"),
      ),
    );
    expect(orders.size).toBeGreaterThan(2);
  });

  it("keeps the closely named chats when the list is cut, and leaves it to the card when they alone are too many", () => {
    const weak = Array.from(
      { length: 50 },
      (_, i) => `Club ${String.fromCharCode(65 + (i % 26))}${i} de García`,
    );
    const pick = pickOf(input, send(["Ana"], weak), seed(3));
    expect(pick?.input.untrusted.chats).toHaveLength(40);
    expect(pick?.input.untrusted.chats.map((c) => c.name)).toContain("Ana");
    expect(pick?.input.untrusted.chats.map((c) => c.name)).toContain("Ana García");
    const strong = Array.from(
      { length: 40 },
      (_, i) => `Ana García ${String.fromCharCode(65 + (i % 26))}${i}`,
    );
    expect(pickOf(input, send(strong), seed(3))).toBeNull();
    expect(pickOf(input, send(strong.slice(0, 39)), seed(3))?.input.untrusted.chats).toHaveLength(40);
  });

  it("binds both questions into one digest, and only the first when there is no second", () => {
    const pick = pickOf(input, send(["Ana"]), seed(1));
    expect(checkDigest(input)).toBe(startInputDigest(input));
    expect(checkDigest(input, pick?.input)).not.toBe(startInputDigest(input));
    const other = pickOf(input, send(["Ana", "Ana López"]), seed(1));
    expect(checkDigest(input, other?.input)).not.toBe(checkDigest(input, pick?.input));
  });
});
