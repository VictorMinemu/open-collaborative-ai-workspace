import { describe, expect, it } from "vitest";
import { browserAction, namedAction } from "./chat-permission";

/** ADR-0150: only an action the API recognises may take the person's message as permission. Everything else asks. */
describe("namedAction", () => {
  it.each([
    ["m0123abcd__send_email", "send"],
    ["listOrders", "read"],
    ["delete_event", "delete"],
    ["publish_page", "publish"],
  ])("recognises %s as %s", (name, action) => expect(namedAction(name)).toBe(action));

  it.each([
    "pay_invoice",
    "create_order",
    "send_wire",
    "createSubscription",
    "add_invoice",
    "crear_pedido",
    "invite_user",
    "update_role",
    "create_api_key",
    "set_password",
    "do_it",
    "run",
  ])("never %s", (name) => expect(namedAction(name)).toBeNull());
});

describe("browserAction", () => {
  const act = (action: string, role: string, name: string, over = {}) =>
    browserAction({ action, host: "app.example.org", secure: true, element: { role, name }, ...over });

  it("fills in fields and follows links", () => {
    expect(act("type", "textbox", "Subject")).toBe("write");
    expect(act("select", "combobox", "Country")).toBe("write");
    expect(act("click", "link", "Reports")).toBe("read");
    expect(act("click", "tab", "History")).toBe("read");
  });

  it("asks for buttons, keys, new sites, plain HTTP and risky names, accented or not", () => {
    expect(act("click", "button", "Continue")).toBeNull();
    expect(act("press", "textbox", "Subject")).toBeNull();
    expect(act("type", "textbox", "Subject", { secure: false })).toBeNull();
    expect(act("type", "textbox", "Subject", { navigateTo: "https://other.example" })).toBeNull();
    for (const name of ["Contraseña", "Número de tarjeta", "CVV", "Password"])
      expect(act("type", "textbox", name)).toBeNull();
    for (const name of ["Confirmar compra", "Delete account", "Cancelar suscripción"])
      expect(act("click", "link", name)).toBeNull();
    expect(browserAction({ action: "click", host: "app.example.org" })).toBeNull();
  });
});
