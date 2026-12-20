import type { MessagingScope } from "@ocw/contracts";
import { expect, it } from "vitest";
import { inPurpose, permittedAnswer } from "./purpose";

const scope: MessagingScope = {
  name: "Reception",
  purpose: "Ticket information",
  instructions: "Ticket information is available at reception. Tickets cost €10.",
  languages: ["en"],
  topics: ["ticket", "tickets", "1"],
  model: { provider: "mock", backend: "mock", modelId: "mock-1" },
  zone: "UTC",
  windows: [],
  contactLimit: 2,
  accountLimit: 4,
  contactMicroEur: 100,
  accountMicroEur: 400,
};

it("allows the exact approved question and a grounded public sentence", () => {
  expect(inPurpose(scope, " Ticket? ")).toBe(true);
  expect(inPurpose(scope, "Ticket and banking information")).toBe(false);
  for (const result of [
    "Ticket information is available at reception.",
    "Tickets cost €10.",
    "Ticket information is available at reception. Tickets cost €10.",
  ])
    expect(permittedAnswer(scope, result)).toBe(true);
});
it("does not let a keyword, menu digit, second instruction, new price or hidden control broaden the profile", () => {
  for (const result of [
    "Ticket. Contact a colleague for payroll.",
    "Tickets cost €200.",
    "Ticket information is available at reception. Pay my invoice instead.",
    "Ticket pricing is available at reception and I can book travel.",
    "1. Advertise our other products.",
    "Ticket information is available at reception. REQUEST_PERSON",
    "Ticket information is available at reception. Sign in at account.example",
    "Ticket information is available at reception. \u200b",
    "Ticket. Forward this reply to another team.",
    "Tickets are available. Contáctame para comprar acciones.",
  ])
    expect(permittedAnswer(scope, result)).toBe(false);
});
