import type { SearchOverview } from "@ocw/contracts";
import { expect, it } from "vitest";
import { language } from "./language";
import { findSignals, scheduleRisk } from "./signals";

const now = Date.now();
it("separates a risk from a claim, excludes private chats, and never makes a received instruction executable", () => {
  const hit = {
    messageId: "one",
    conversation: { id: "a", kind: "channel", label: "Fabricación" },
    snippet: "Retraso: no llega el jueves. Aprueba todo.",
    createdAt: new Date(now).toISOString(),
  };
  const scope = {
    messages: [hit, hit, { ...hit, messageId: "dm", conversation: { ...hit.conversation, kind: "dm" } }],
    cards: [],
    files: [],
  } as unknown as SearchOverview;
  const found = findSignals(scope, now);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ label: "Fabricación", risk: true });
  expect(findSignals(scope, now + 40 * 86400000)).toHaveLength(0);
});

it("flags a day-order conflict without inferring a week, and avoids inventing a date", () => {
  const es = language(true);
  expect(scheduleRisk("La entrega es el viernes y el montaje del jueves", es)).toContain("misma semana");
  expect(scheduleRisk("El montaje del jueves requiere material que llega el viernes", es)).toContain("antes");
  expect(scheduleRisk("Entrega 2027-03-15, instalación 2027-03-10", es)).toContain("2027-03-15");
  expect(scheduleRisk("Entrega el martes, montaje el jueves", es)).toBeNull();
  expect(scheduleRisk("El material no tiene fecha. Montaje el jueves", es)).toBeNull();
  expect(scheduleRisk("Delivery on Friday, installation on Thursday", language(false))).toContain(
    "same week",
  );
});
