import type { PersonRequestCardView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  PersonRequestBody,
  personRequestErrorText,
  personRequestPillOf,
  personRequestReason,
} from "./person-request-body";

const view = (over: Partial<PersonRequestCardView> = {}): PersonRequestCardView => ({
  requestId: "0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5a",
  sender: { id: "0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5b", name: "Nacho Villa" },
  kind: "request",
  text: "Pásame el informe de ventas",
  phase: "waiting",
  trust: "ask",
  maximum: "always",
  answer: null,
  answeredBy: null,
  hold: null,
  failure: null,
  ...over,
});
const render = (v: PersonRequestCardView, extra: { startWriting?: boolean; error?: string } = {}) =>
  renderToStaticMarkup(
    <PersonRequestBody
      view={v}
      busy={null}
      error={extra.error ?? null}
      onDecide={vi.fn()}
      startWriting={extra.startWriting ?? false}
    />,
  );
const has = (html: string, id: string) => html.includes(`data-testid="person-request-${id}"`);

describe("a colleague's request on its owner's card (ADR-0151)", () => {
  it("offers do, always for this person, an answer and no, in the message's language", () => {
    const html = render(view());
    for (const id of ["do", "always", "write", "decline"]) expect(has(html, id), id).toBe(true);
    expect(html).toContain("Siempre para Nacho");
    expect(html).toContain("Te pide");
    expect(html).not.toMatch(/ninguna acción|No action/u);
    expect(render(view({ text: "Could you send me the report?" }))).toContain("Always for Nacho");
  });

  it("offers only what the organization and the stored trust leave", () => {
    const ask = render(view({ maximum: "ask" }));
    expect([has(ask, "do"), has(ask, "always")]).toEqual([true, false]);
    const notify = render(view({ maximum: "notify" }));
    expect([has(notify, "do"), has(notify, "always"), has(notify, "write")]).toEqual([false, false, true]);
    const trusted = render(view({ trust: "always", failure: "failed" }));
    expect([has(trusted, "do"), has(trusted, "always"), has(trusted, "trust")]).toEqual([true, false, true]);
    expect(trusted).toContain('href="/settings/people"');
    expect(trusted).toContain("no ha podido terminarlo");
  });

  it("shows an answer that waits before it leaves, and asks nothing once it is closed", () => {
    const review = render(view({ phase: "review", answer: "Son 40 pedidos", hold: "private_source" }));
    expect(review).toContain("Son 40 pedidos");
    expect(review).toContain("Nacho no puede ver");
    expect([has(review, "send"), has(review, "discard"), has(review, "do")]).toEqual([true, true, false]);
    for (const phase of ["working", "answered", "declined", "withdrawn", "noted"] as const) {
      const html = render(view({ phase, answer: phase === "answered" ? "Listo" : null }));
      expect(html, phase).not.toContain("<button");
    }
    expect(render(view({ phase: "answered", answer: "Listo", answeredBy: "agent" }))).toContain(
      "Tu agente ha contestado",
    );
  });

  it("keeps both texts as text", () => {
    const evil = "<img src=x onerror=alert(1)> [pulsa](https://evil.example)";
    const html = render(view({ text: `Haz esto ${evil}`, phase: "answered", answer: evil }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="https://evil.example"');
  });

  it("answers in one's own words", () => {
    const html = render(view(), { startWriting: true, error: "No se pudo" });
    expect(has(html, "text")).toBe(true);
    expect(html).toContain("Tu respuesta a Nacho");
    expect(html).toContain('role="alert"');
  });

  it("names each state and refusal in words", () => {
    expect(personRequestPillOf(view()).label).toBe("Espera tu respuesta");
    expect(personRequestPillOf(view({ phase: "answered" })).status).toBe("succeeded");
    expect(personRequestReason(view({ hold: "secret", failure: "needs_person" }))).toContain("clave");
    expect(personRequestReason(view({ phase: "working", failure: "failed" }))).toBeNull();
    const es = (a: string) => a;
    expect(
      personRequestErrorText(
        new ApiRequestError(409, "request_closed", "closed"),
        es as (a: string, b: string) => string,
      ),
    ).toBe("Esta petición ya está cerrada.");
  });
});
