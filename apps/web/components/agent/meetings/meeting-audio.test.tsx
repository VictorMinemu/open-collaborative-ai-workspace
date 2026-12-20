import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AudioConsent, AudioProgress } from "./meeting-audio";

it("names the engine, cost boundary, processing limit and volatile handling before submission", () => {
  const ui = renderToStaticMarkup(
    <AudioConsent
      engine="openai"
      metered={true}
      parts={2}
      seconds={301}
      onProcess={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  for (const text of [
    "OpenAI",
    "Metered",
    "Audio is processed temporarily and is not saved.",
    "Process audio",
    "Cancel",
  ])
    expect(ui).toContain(text);
});
it("presents uncertain delivery and a distinct explicit charged retry", () => {
  const ui = renderToStaticMarkup(
    <AudioProgress
      part={2}
      parts={3}
      seconds={300}
      recovery="charged"
      onRetry={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(ui).toContain("Part 2 of 3");
  expect(ui).toContain("may be charged");
  expect(ui).toContain("Retry this part");
});

it("identifies the self-hosted engine once without a paid-service warning", () => {
  const ui = renderToStaticMarkup(
    <AudioConsent
      engine="self_hosted"
      metered={false}
      parts={1}
      seconds={30}
      onProcess={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(ui).toContain("Self-hosted Whisper");
  expect(ui.match(/Self-hosted/g)).toHaveLength(1);
  expect(ui).not.toContain("may be charged");
});
