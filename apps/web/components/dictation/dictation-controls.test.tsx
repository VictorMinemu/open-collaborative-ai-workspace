import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Dictation } from "@/lib/use-dictation";
import { DictationBar, DictationButton } from "./dictation-controls";

/**
 * 07.13.1.1.5 D-06: the one microphone button and the recording bar every composer mounts. Static markup in node: the
 * labels and pressed state, the timer, the five level bars, Cancel and Done, the transcribing line and the live region.
 */

const noop = () => {};

const dictation = (d: Partial<Dictation> = {}): Dictation => ({
  available: true,
  disabled: false,
  blockedReason: null,
  phase: "idle",
  elapsedMs: 0,
  limitMs: 300_000,
  levels: [0, 0, 0, 0, 0],
  announcement: "",
  toggle: noop,
  done: noop,
  cancel: noop,
  ...d,
});

const tagOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

describe("DictationButton", () => {
  it("idle: Dictate, not pressed, a mic icon, the caller's classes", () => {
    const html = renderToStaticMarkup(<DictationButton dictation={dictation()} className="caller-class" />);
    const tag = tagOf(html, "dictation-button");
    expect(tag).toContain('aria-label="Dictate"');
    expect(tag).toContain('aria-pressed="false"');
    expect(tag).toContain('type="button"');
    expect(tag).toContain("caller-class");
    expect(tag).not.toContain("disabled");
    expect(html).toContain("lucide-mic");
  });

  it("recording: pressed, Stop and insert, the red mic", () => {
    const html = renderToStaticMarkup(<DictationButton dictation={dictation({ phase: "recording" })} />);
    const tag = tagOf(html, "dictation-button");
    expect(tag).toContain('aria-pressed="true"');
    expect(tag).toContain('aria-label="Stop and insert dictation"');
    expect(tag).toContain("text-destructive");
  });

  it("transcribing: disabled with a spinner", () => {
    const html = renderToStaticMarkup(<DictationButton dictation={dictation({ phase: "transcribing" })} />);
    expect(tagOf(html, "dictation-button")).toContain("disabled");
    expect(html).toContain("animate-spin");
  });

  it("a blocked microphone is disabled and says why in its title", () => {
    const blockedReason = "You've used today's dictation minutes.";
    const html = renderToStaticMarkup(
      <DictationButton dictation={dictation({ blockedReason, disabled: true })} />,
    );
    const tag = tagOf(html, "dictation-button");
    expect(tag).toContain("disabled");
    expect(tag).toContain('title="You&#x27;ve used today&#x27;s dictation minutes."');
  });

  it("near the limit the title gives the time left", () => {
    const html = renderToStaticMarkup(
      <DictationButton dictation={dictation({ phase: "recording", elapsedMs: 280_000, limitMs: 300_000 })} />,
    );
    expect(tagOf(html, "dictation-button")).toContain('title="0:20 left"');
    const early = renderToStaticMarkup(
      <DictationButton dictation={dictation({ phase: "recording", elapsedMs: 10_000 })} />,
    );
    expect(tagOf(early, "dictation-button")).not.toContain("title=");
  });

  it("takes a custom test id (New session) and renders nothing when dictation is unavailable", () => {
    expect(
      renderToStaticMarkup(<DictationButton dictation={dictation()} testId="new-session-dictate" />),
    ).toContain('data-testid="new-session-dictate"');
    expect(renderToStaticMarkup(<DictationButton dictation={dictation({ available: false })} />)).toBe("");
  });
});

describe("DictationBar", () => {
  it("recording: the live dot, five level bars, the timer, Cancel and Done", () => {
    const html = renderToStaticMarkup(
      <DictationBar
        dictation={dictation({ phase: "recording", elapsedMs: 7_400, levels: [0, 0.25, 1, 0.5, 0] })}
      />,
    );
    expect(html).toContain('data-testid="dictation-bar"');
    expect(html.match(/data-testid="dictation-timer"[^>]*>([^<]*)</)?.[1]).toBe("0:07");
    expect(html.match(/data-testid="dictation-level"/g)).toHaveLength(5);
    expect(tagOf(html, "dictation-cancel")).toContain('aria-label="Cancel dictation"');
    expect(tagOf(html, "dictation-done")).toContain('aria-label="Insert dictation"');
    // Phones and tablets below lg: 44 px targets.
    expect(tagOf(html, "dictation-cancel")).toContain("max-lg:min-h-11");
    expect(tagOf(html, "dictation-done")).toContain("max-lg:min-h-11");
  });

  it("the level bars take their heights from the levels", () => {
    const html = renderToStaticMarkup(
      <DictationBar dictation={dictation({ phase: "recording", levels: [0, 0.25, 1, 0.5, 0] })} />,
    );
    const heights = [...html.matchAll(/data-testid="dictation-level"[^>]*style="height:([0-9.]+)px"/g)].map(
      (m) => Number(m[1]),
    );
    expect(heights).toHaveLength(5);
    expect(heights[2]).toBeGreaterThan(heights[1] as number);
    expect(heights[1]).toBeGreaterThan(heights[0] as number);
    expect(heights[0]).toBe(heights[4]);
  });

  it("transcribing shows Transcribing…", () => {
    const html = renderToStaticMarkup(<DictationBar dictation={dictation({ phase: "transcribing" })} />);
    expect(text(html)).toContain("Transcribing…");
    expect(html).toContain('data-testid="dictation-transcribing"');
    expect(html).not.toContain('data-testid="dictation-bar"');
  });

  it("idle renders only the polite live region, which carries the announcement", () => {
    const idle = renderToStaticMarkup(<DictationBar dictation={dictation()} />);
    expect(idle).not.toContain("dictation-bar");
    expect(idle).not.toContain("dictation-transcribing");
    expect(idle).toMatch(/<div[^>]*role="status"[^>]*aria-live="polite"[^>]*><\/div>/);
    const said = renderToStaticMarkup(
      <DictationBar dictation={dictation({ announcement: "Dictation inserted" })} />,
    );
    expect(said).toMatch(/role="status"[^>]*>Dictation inserted</);
  });

  it("unavailable: only the empty live region", () => {
    const html = renderToStaticMarkup(<DictationBar dictation={dictation({ available: false })} />);
    expect(html).toMatch(/^<div[^>]*role="status"[^>]*><\/div>$/);
  });
});
