import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DeliveryCard, type DeliveryPreview, DraftBody, DraftContext } from "./draft-body";
import { language } from "./language";

const draft: DeliveryPreview = {
  id: "reply",
  recipient: "Nacho Ortiz",
  kind: "notice",
  subject: "Llegamos a las 10 <img src=x> *sin* formato.",
  state: "ready",
};
const send = vi.fn();
const controls = { editing: false, start: vi.fn(), done: vi.fn(), cancel: vi.fn(), change: vi.fn() };
const render = (preview: DeliveryPreview, id = draft.id) =>
  renderToStaticMarkup(
    <DraftContext.Provider
      value={{
        id: preview.id,
        body: (
          <DeliveryCard
            editor={controls}
            preview={preview}
            say={language(true)}
            onSend={send}
            onEdit={vi.fn()}
          />
        ),
      }}
    >
      <DraftBody messageId={id}>Original</DraftBody>
    </DraftContext.Provider>,
  );
it("replaces only the reviewed message and shows the literal delivery once", () => {
  expect(render(draft, "earlier")).toBe("Original");
  expect(renderToStaticMarkup(<DraftBody messageId="reply">Original</DraftBody>)).toBe("Original");
  const html = render(draft);
  expect(html).not.toContain("Original");
  expect(html.match(/Llegamos/g)).toHaveLength(1);
  expect(html).toContain("&lt;img src=x&gt; *sin*");
  expect(html).toContain("Nacho Ortiz");
  expect(html).toContain("Aviso");
  expect(html).toContain("Pedir cambios");
  expect(html).toContain("Enviar");
  expect(send).not.toHaveBeenCalled();
});
it("never offers another send for a pending, blocked or delivered request", () => {
  for (const state of ["sending", "sent", "blocked"] as const) {
    const html = render({ ...draft, kind: "request", state, reason: "Revisa el destinatario." });
    expect(html).toContain("Petición");
    expect(html).not.toContain("<button");
    expect(html).toContain(
      { sending: "Enviando", sent: "Enviado", blocked: "Revisa el destinatario." }[state],
    );
  }
});

it("offers an inline literal editor and disables confirmation on invalid text", () => {
  const editor = { ...controls, editing: true };
  const editing = (subject: string) =>
    renderToStaticMarkup(
      <DeliveryCard
        preview={{ ...draft, subject }}
        say={language(true)}
        onSend={send}
        onEdit={vi.fn()}
        editor={editor}
      />,
    );
  expect(render(draft)).toContain("Editar");
  const html = editing(draft.subject);
  expect(html).toContain('data-testid="delivery-text"');
  expect(html).toContain('aria-label="Mensaje"');
  expect(html).toContain("&lt;img src=x&gt;");
  expect(html).toContain("Listo");
  expect(html).toContain("Cancelar");
  expect(html).not.toContain("Pedir cambios");
  expect(html).not.toContain('disabled=""');
  const empty = editing("  ");
  expect(empty).toContain('aria-invalid="true"');
  expect(empty.match(/ disabled=""/g)).toHaveLength(2);
  expect(editing(`sk-${"x".repeat(30)}`)).toContain("credenciales");
  expect(send).not.toHaveBeenCalled();
});
