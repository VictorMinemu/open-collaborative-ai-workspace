import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SteerConfirmBody } from "./steer-confirm";

it("offers an explicit choice with skip initially off", () => {
  const html = renderToStaticMarkup(<SteerConfirmBody steer={() => {}} keep={() => {}} />);
  for (const id of [
    "Send into the current answer?",
    "The agent reads it at its next step.",
    "steer-confirm-skip",
    "steer-confirm-keep",
    "steer-confirm-steer",
    "Keep queued",
  ])
    expect(html).toContain(id);
  expect(html).not.toContain("checked");
});
