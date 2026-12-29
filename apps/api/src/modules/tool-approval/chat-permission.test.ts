import { describe, expect, it } from "vitest";
import { browserAction, namedAction } from "./chat-permission";

/** ADR-0150: only an action the API recognises may take the person's message as permission. Everything else asks. */
describe("namedAction", () => {
  it.each([
    ["m0123abcd__send_email", "send"],
    ["listOrders", "read"],
    ["list_transactions", "read"],
    ["GMAIL_SEND_EMAIL", "send"],
    ["send_channel_message", "send"],
    ["create_calendar_event", "write"],
    ["share_file", "share"],
    ["delete_event", "delete"],
    ["publish_page", "publish"],
    // The provider's own names for a social network (ADR-0167).
    ["INSTAGRAM_GET_IG_USER_MEDIA", "read"],
    ["INSTAGRAM_CREATE_POST", "publish"],
    ["INSTAGRAM_REPLY_TO_COMMENT", "send"],
    ["FACEBOOK_CREATE_POST", "publish"],
    ["LINKEDIN_CREATE_LINKED_IN_POST", "publish"],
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
    "find_and_book_flight",
    "create_order_from_list",
    "subscribe_to_list",
    "CREATE_LIST",
    "ADD_TO_LIST",
    "MARK_AS_READ",
    "OUTLOOK_MARK_MESSAGE_READ",
    "UPDATE_READ_STATUS",
    "SEARCH_AND_ARCHIVE",
    "clear_list",
    "revoke_admin_access",
    "remove_payment_method",
    "delete_api_key",
    "delete_and_refund",
    "add_collaborator",
    "add_user_to_group",
    "set_owner",
    "send_money",
    "create_transaction",
    "add_beneficiary",
    "send_gift_card",
    "send_usdc",
    "create_bill",
    "set_autoresponder",
    "update_vacation_settings",
    "create_hook",
    "create_dns_record",
    "list_and_deploy",
    "search_and_settle",
    "create_mail_filter",
    "update_forwarding",
    "do_it",
    "run",
    "INSTAGRAM_ENABLE_WEBHOOK_SUBSCRIPTIONS",
    "FACEBOOK_CREATE_AD_SET",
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
    for (const name of ["", "支付", "→"]) expect(act("click", "link", name)).toBeNull();
    expect(browserAction({ action: "click", host: "app.example.org" })).toBeNull();
  });

  it("takes a whole publication and the buttons that only move around, only on a network that allows it (ADR-0167)", () => {
    const on = (host: string, over: object) =>
      browserAction({
        host,
        secure: true,
        signedIn: true,
        action: "publish",
        value: "Hi",
        files: [],
        ...over,
      });
    expect(on("www.instagram.com", {})).toBe("publish");
    expect(on("www.instagram.com", { signedIn: false })).toBeNull();
    expect(on("www.instagram.com", { secure: false })).toBeNull();
    // Their terms forbid automating the website: always the card. Any other site: nobody reviewed it.
    for (const host of ["www.linkedin.com", "x.com", "app.example.org", "instagram.com.evil.example"])
      expect(on(host, {}), host).toBeNull();
    const button = (host: string, name: string) =>
      on(host, { action: "click", element: { role: "button", name } });
    expect(button("www.instagram.com", "Not now")).toBe("read");
    expect(button("www.instagram.com", "View all 12 comments")).toBe("read");
    for (const name of ["Share", "Follow", "Like", "Delete", "Send"])
      expect(button("www.instagram.com", name), name).toBeNull();
    expect(button("x.com", "Not now")).toBeNull();
  });
});
