import type { BotQueueState } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BotQueueLine } from "./bot-queue-line";
import { QueueStrip } from "./queue-strip";
import { SteeredMark } from "./steered-mark";

const strip = (state: BotQueueState, position = 1, steerable = true, hasContext = false) =>
  renderToStaticMarkup(
    <QueueStrip
      messageId="m"
      item={{ state, position, hasContext }}
      count={3}
      steerable={steerable}
      remove={() => {}}
      runNext={() => {}}
      steer={() => {}}
      resend={() => {}}
    />,
  );
it("renders only the actions that apply to a queued message", () => {
  const first = strip("queued");
  for (const attr of [
    'data-state="queued"',
    'data-message-id="m"',
    'data-position="1"',
    "queue-chip",
    "queue-steer",
    "queue-remove",
    "Queued · 1 of 3",
  ])
    expect(first).toContain(attr);
  expect(strip("queued", 1, false)).not.toContain("queue-run-next");
  expect(strip("queued", 2, false)).toContain("queue-run-next");
  const context = strip("queued", 2, true, true);
  expect(context).toContain("queue-context-note");
  expect(context).not.toContain("queue-steer");
  expect(context).not.toContain("queue-run-next");
  expect(strip("dispatched")).toBe("");
  expect(strip("steered")).toContain("Steered into the answer");
  expect(strip("steering")).toContain("Steering…");
  for (const state of ["steered", "steering"] as const) expect(strip(state)).not.toContain("<button");
  for (const state of ["removed", "expired"] as const) expect(strip(state)).toContain("queue-resend");
});
it("announces the count and escapes the 60 character excerpt", () => {
  expect(renderToStaticMarkup(<BotQueueLine count={4} show={() => {}} />)).toContain(
    "4 queued · runs after the current answer",
  );
  expect(renderToStaticMarkup(<BotQueueLine count={0} show={() => {}} />)).toBe("");
  const text = renderToStaticMarkup(<SteeredMark body={`<i>${"a".repeat(100)}`} />);
  expect(text).toContain("&lt;i&gt;");
  expect(text).not.toContain("a".repeat(58));
});
