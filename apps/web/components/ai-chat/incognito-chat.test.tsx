import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { IncognitoDisclosure, privateClock } from "./incognito-chat";

vi.mock("next/navigation", () => ({ usePathname: () => "/chat/ai/incognito" }));
it("discloses the processor, model, retention and local lifetime before an explicit Start", () => {
  const markup = renderToStaticMarkup(
    <IncognitoDisclosure
      offer={{
        available: true,
        model: "test-1",
        reviewId: "a".repeat(64),
        location: "self_hosted",
        processor: "Local engine",
        retention: "No content retained",
      }}
      start={() => {}}
      busy={false}
    />,
  );
  for (const s of [
    "This chat ends 30 minutes after you start.",
    "Leaving or hiding it clears the text.",
    "Tandem keeps a record that the session existed and records usage.",
    "It does not keep the messages or add them to memory.",
    "test-1",
    "No content retained",
    "Local engine",
    "Start",
  ])
    expect(markup).toContain(s);
  expect(markup).not.toMatch(/textarea|<input|download=|a{64}/u);
});
it("disables Start when no endpoint qualifies and rounds down to zero on expiry", () => {
  const markup = renderToStaticMarkup(
    <IncognitoDisclosure offer={{ available: false }} start={() => {}} busy={false} />,
  );
  expect(markup).toContain("Incognito chat is unavailable in this workspace.");
  expect(markup).toContain("disabled");
  expect([1800000, 60000, 100, 0, -2].map(privateClock)).toEqual([
    "30:00",
    "01:00",
    "00:01",
    "00:00",
    "00:00",
  ]);
});
