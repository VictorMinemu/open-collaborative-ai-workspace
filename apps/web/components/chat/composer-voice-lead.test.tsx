import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Dictation } from "@/lib/use-dictation";
import { Composer, focusComposerTarget, voiceLeadShown } from "./composer";

/**
 * Phase 35-25 (D-19; UI-SPEC § 1.5): the composer's optional voice lead, rendered to static markup in node. The one
 * dictation hook is a stub here, so each case sets what `useDictation` reports (available, disabled, phase) and reads
 * what the composer shows. Without `voiceLead` the composer is the one every other chat mounts.
 */

const noop = () => {};

const h = vi.hoisted(() => ({
  dictation: null as unknown as Dictation,
  onValueChange: null as null | ((next: string, caret: number) => void),
}));

vi.mock("@/lib/use-dictation", () => ({
  useDictation: (opts: { onValueChange: (next: string, caret: number) => void }) => {
    h.onValueChange = opts.onValueChange;
    return h.dictation;
  },
}));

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

const rendered: Dictation[] = [];
const lead = (active = true) => ({
  active,
  placeholder: "Type or dictate your answer",
  render: (d: Dictation): ReactNode => {
    rendered.push(d);
    return createElement("button", { type: "button", "data-testid": "lead-probe" }, "Answer by voice");
  },
});

function markup(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Composer placeholder="Type your answer" candidates={[]} onSend={() => {}} {...props} />
    </QueryClientProvider>,
  );
}

const textarea = (html: string) => html.match(/<textarea[^>]*>/)?.[0] ?? "";
/** The opening tag of the row that holds the field, the mic and Send. */
const fieldRow = (html: string) => {
  const at = html.indexOf('data-testid="composer-field-row"');
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", start) + 1);
};

beforeEach(() => {
  h.dictation = dictation();
  h.onValueChange = null;
  rendered.length = 0;
});

describe("Composer without voiceLead (every other chat)", () => {
  it("renders as today: the field, its placeholder and the mic when dictation is available", () => {
    const html = markup();
    expect(textarea(html)).toContain('placeholder="Type your answer"');
    // Not one new attribute: no row test id, nothing hidden.
    expect(html).not.toContain("composer-field-row");
    expect(html).not.toMatch(/\shidden=""/);
    expect(html).toContain('data-testid="dictation-button"');
    expect(html).not.toContain("composer-voice-lead");
  });

  it("with dictation unavailable there is no mic, as today", () => {
    h.dictation = dictation({ available: false });
    const html = markup();
    expect(html).not.toContain('data-testid="dictation-button"');
    expect(textarea(html)).toContain('placeholder="Type your answer"');
  });
});

describe("Composer with voiceLead (the stage, D-19)", () => {
  it("active, dictation available, empty draft and idle: the lead in the field's place, the field hidden but mounted", () => {
    const html = markup({ voiceLead: lead() });
    expect(html).toContain('data-testid="composer-voice-lead"');
    expect(html).toContain('data-testid="lead-probe"');
    expect(rendered.at(-1)).toBe(h.dictation);
    // The field is still there (its ref, draft and the transcript's insertion point), only not shown.
    expect(textarea(html)).toContain('data-testid="composer"');
    expect(fieldRow(html)).toMatch(/\shidden(=""|\s|>)/);
    expect(textarea(html)).toContain('placeholder="Type or dictate your answer"');
    // The lead comes before the hidden row, in the card's place for the field.
    expect(html.indexOf("composer-voice-lead")).toBeLessThan(html.indexOf("composer-field-row"));
  });

  it("dictation unavailable: no lead, the field shows with the no-dictation placeholder", () => {
    h.dictation = dictation({ available: false });
    const html = markup({ voiceLead: lead() });
    expect(html).not.toContain("composer-voice-lead");
    expect(html).not.toContain("lead-probe");
    expect(fieldRow(html)).not.toMatch(/\shidden(=|\s|>)/);
    expect(textarea(html)).toContain('placeholder="Type your answer"');
    expect(html).not.toContain('data-testid="dictation-button"');
  });

  it("dictation disabled (closed composer or today's minutes used): no lead, the normal placeholder", () => {
    h.dictation = dictation({ disabled: true, blockedReason: "You've used today's dictation minutes." });
    const html = markup({ voiceLead: lead() });
    expect(html).not.toContain("composer-voice-lead");
    expect(textarea(html)).toContain('placeholder="Type your answer"');
  });

  it("not active (the person chose to type): the field shows, with the dictation placeholder and the mic", () => {
    const html = markup({ voiceLead: lead(false) });
    expect(html).not.toContain("composer-voice-lead");
    expect(fieldRow(html)).not.toMatch(/\shidden(=|\s|>)/);
    expect(textarea(html)).toContain('placeholder="Type or dictate your answer"');
    expect(html).toContain('data-testid="dictation-button"');
  });

  it("recording: the existing DictationBar with its timer and stop, and no lead", () => {
    h.dictation = dictation({ phase: "recording", elapsedMs: 12_000 });
    const html = markup({ voiceLead: lead() });
    expect(html).toContain('data-testid="dictation-bar"');
    expect(html).toContain('data-testid="dictation-timer"');
    expect(html).toContain('data-testid="dictation-done"');
    expect(html).not.toContain("composer-voice-lead");
    expect(fieldRow(html)).not.toMatch(/\shidden(=|\s|>)/);
  });

  it("transcribing: the existing transcribing line, and no lead", () => {
    h.dictation = dictation({ phase: "transcribing" });
    const html = markup({ voiceLead: lead() });
    expect(html).toContain('data-testid="dictation-transcribing"');
    expect(html).not.toContain("composer-voice-lead");
  });

  it("a transcript lands in the draft and is never sent by dictation", () => {
    const onSend = vi.fn();
    markup({ voiceLead: lead(), onSend });
    expect(h.onValueChange).toBeTypeOf("function");
    h.onValueChange?.("Hola, esto es un dictado de prueba.", 35);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("voiceLeadShown, the one rule", () => {
  const base = { active: true, dictation: dictation(), draft: "", files: 0, editing: false };
  it("shows only with an active lead, dictation on, an empty draft, no file and an idle phase", () => {
    expect(voiceLeadShown(base)).toBe(true);
    expect(voiceLeadShown({ ...base, active: false })).toBe(false);
    expect(voiceLeadShown({ ...base, dictation: dictation({ available: false }) })).toBe(false);
    expect(voiceLeadShown({ ...base, dictation: dictation({ disabled: true }) })).toBe(false);
    expect(voiceLeadShown({ ...base, files: 1 })).toBe(false);
    for (const phase of ["requesting", "recording", "transcribing"] as const)
      expect(voiceLeadShown({ ...base, dictation: dictation({ phase }) })).toBe(false);
  });

  it("never comes back over a field the person is editing (typed, then cleared), only after a send", () => {
    expect(voiceLeadShown({ ...base, editing: true })).toBe(false);
  });

  it("a transcript in the draft shows the field for review (spaces alone do not)", () => {
    expect(voiceLeadShown({ ...base, draft: "Hola, esto es un dictado de prueba." })).toBe(false);
    expect(voiceLeadShown({ ...base, draft: "   " })).toBe(true);
  });
});

describe("focusComposerTarget: focus() while the lead shows", () => {
  const el = () => ({ focus: vi.fn() });
  it("focuses the lead's first control while it shows, else the field", () => {
    const first = el();
    const field = el();
    const leadEl = { querySelector: vi.fn(() => first) };
    focusComposerTarget(leadEl as never, field as never);
    expect(leadEl.querySelector).toHaveBeenCalledWith("button, a[href], [tabindex]:not([tabindex='-1'])");
    expect(first.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(field.focus).not.toHaveBeenCalled();
    focusComposerTarget(null, field as never);
    expect(field.focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});
