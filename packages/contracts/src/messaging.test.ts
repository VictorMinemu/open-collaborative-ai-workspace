import { expect, it } from "vitest";
import { MessagingAccountCreate, MessagingAccountEdit, messagingControl } from "./messaging";

it("uses the same exact human requests before routing, on the worker and in the client", () => {
  for (const word of [
    "PERSONA",
    "Person",
    "HUMAN",
    "Talk to a person",
    "Hablar con una persona",
    "  ＰＥＲＳＯＮＡ  ",
  ])
    expect(messagingControl(word)).toBe("persona");
  for (const word of ["Hello", "Personality", "ALTA later", "I wrote BAJA"])
    expect(messagingControl(word)).toBeNull();
  expect(messagingControl("  ＢＡＪＡ  ")).toBe("baja");
  expect(messagingControl("alta")).toBe("alta");
});
it("rejects a raw messaging credential or address as an account label", () => {
  const create = { provider: "telegram", mode: "shared" };
  for (const label of [
    "731000001:" + "Q".repeat(34),
    "Help 111111@s.whatsapp.net",
    "Desk\nspoof",
    "Desk +1 202 555 0199",
    "Desk 111111@lid",
  ]) {
    expect(MessagingAccountCreate.safeParse({ ...create, label }).success).toBe(false);
    expect(MessagingAccountEdit.safeParse({ expectedRevision: 2, label }).success).toBe(false);
  }
  expect(MessagingAccountCreate.safeParse({ ...create, label: "Reception 2" }).success).toBe(true);
});
