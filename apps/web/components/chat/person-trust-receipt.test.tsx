import type { PersonTrustCardView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PersonTrustReceiptLine } from "./person-trust-receipt";

const ES = "Haré lo que pida Nacho Villa sin preguntarte";
const view: PersonTrustCardView = { personId: "0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5a", undo: "ask" };
const render = (title: string, v: PersonTrustCardView | null, state: "idle" | "busy" | "failed" = "idle") =>
  renderToStaticMarkup(<PersonTrustReceiptLine title={title} view={v} state={state} onUndo={vi.fn()} />);

describe("the line a change of trust leaves in the chat (ADR-0151)", () => {
  it("says what was saved and offers Undo in the same language", () => {
    expect(render(ES, view)).toContain(ES);
    expect(render(ES, view)).toContain("Deshacer");
    expect(render("I'll do what Nacho Villa asks without asking you", view)).toContain("Undo");
  });

  it("offers nothing once the level changed again, or when there is nothing to go back to", () => {
    expect(render(ES, null)).not.toContain("<button");
    expect(render(ES, null)).toContain("Ya no se aplica");
    const first = render(ES, { ...view, undo: null });
    expect(first).not.toContain("<button");
    expect(first).not.toContain("Ya no se aplica");
  });

  it("waits while it saves and says when it could not", () => {
    expect(render(ES, view, "busy")).toContain("disabled");
    expect(render(ES, view, "failed")).toContain('role="alert"');
  });
});
