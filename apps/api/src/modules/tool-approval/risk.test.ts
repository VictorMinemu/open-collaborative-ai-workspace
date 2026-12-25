import { describe, expect, it } from "vitest";
import { dangerousAction } from "../../lib/approval-actions";
import { actionTypeFor, asksByDefault, preapprovalBlock, reviewableArguments } from "./risk";

const tool = "m1234abcd__write_note";
const input = { tool, args: { text: "yes" }, outside: false, destructive: false, knownDestination: false };
describe("approval storage", () => {
  it("refuses recognized credentials before a card or durable canonical action can be created", () => {
    const text = `API_KEY=${"test".repeat(10)}`;
    expect(reviewableArguments({ items: [{ text }] })).toEqual({ reason: "arguments_invalid" });
    expect(reviewableArguments({ text: "\ud800" })).toEqual({ reason: "arguments_invalid" });
    expect(reviewableArguments({ text: "a".repeat(32768) })).toEqual({ reason: "arguments_too_large" });
    expect(reviewableArguments({ text: "hello", id: 2 })).toEqual({ canonical: '{"id":2,"text":"hello"}' });
  });
});

describe("actions a person accepts on their own connector", () => {
  it.each([
    "OUTLOOK_SEND_EMAIL",
    "OUTLOOK_REPLY_EMAIL",
    "GMAIL_DELETE_MESSAGE",
    "GITHUB_DELETE_A_REPOSITORY",
    "GITHUB_ADD_A_REPOSITORY_COLLABORATOR_PERMISSION",
    "STRIPE_CREATE_REFUND",
    "SLACK_POST_MESSAGE",
    "GMAIL_FETCH_AND_SEND",
    "DELETE_FROM_LIST",
    "sendMail",
  ])("announces %s", (name) => expect(dangerousAction(`m1234abcd__${name}`)).toBe(true));
  it.each([
    "OUTLOOK_CREATE_DRAFT",
    "OUTLOOK_LIST_SENT_MESSAGES",
    "OUTLOOK_GET_MESSAGE",
    "GITHUB_LIST_REPOSITORY_INVITATIONS",
    "GITHUB_GET_A_WEBHOOK_PAYLOAD",
    "GITHUB_CREATE_AN_ISSUE",
    "REDDIT_GET_POSTS",
    "PAYPAL_LIST_INVOICES",
    "notion-query-data-sources",
  ])("runs %s directly, with or without a provider hint", (name) => {
    expect(dangerousAction(`m1234abcd__${name}`)).toBe(false);
    expect(dangerousAction(`m1234abcd__${name}`, true)).toBe(false);
  });
  it.each([
    "LIST_DELETE",
    "DROP_SEARCH_INDEX",
    "DESTROY_LIST",
    "CLEAR_LIST",
    "MAILCHIMP_ARCHIVE_LIST_MEMBER",
  ])("never takes %s for a read", (name) => expect(dangerousAction(`m1234abcd__${name}`, true)).toBe(true));
  it.each([
    "LIST_DELETE_ITEM",
    "list_delete-2",
    "LIST_SEND_CAMPAIGN",
    "CLEAR_LIST",
    "CANCEL_SUBSCRIPTION",
    "DISABLE_USER",
    "RESET_WORKSPACE",
    "CLEAR_AND_UPDATE_SHEET",
    "UPDATE_AND_CLEAR_SHEET",
    "CREATE_OR_CANCEL_SUBSCRIPTION",
    "LIST_MEMBERS_DELETE_ALL",
    "LIST_INVITE_MEMBER",
  ])("announces %s even when the provider calls it harmless", (name) => {
    expect(dangerousAction(`m1234abcd__${name}`, false)).toBe(true);
    expect(dangerousAction(`m1234abcd__${name}`, true)).toBe(true);
  });
  it.each(["GMAIL_LIST_SEND_AS", "GET_SHARE_LINK", "LIST_POST_COMMENTS"])(
    "reads %s directly only when the catalog says it is read-only",
    (name) => {
      expect(dangerousAction(`m1234abcd__${name}`, false, true)).toBe(false);
      expect(dangerousAction(`m1234abcd__${name}`)).toBe(true);
    },
  );
  it("never lets a read-only mark lift an action that leads or is chained", () => {
    expect(dangerousAction("m1234abcd__DELETE_LIST", false, true)).toBe(true);
    expect(dangerousAction("m1234abcd__FETCH_AND_SEND", false, true)).toBe(true);
  });
  it("ignores a read-only mark that the same provider contradicts", () => {
    expect(dangerousAction("m1234abcd__LIST_DELETE_ITEM", true, true)).toBe(true);
  });
  it.each(["TRELLO_ADD_CARD_TO_LIST", "CREATE_LIST"])("keeps the everyday edit %s direct", (name) =>
    expect(dangerousAction(`m1234abcd__${name}`, true)).toBe(false),
  );
  it("trusts the catalog's destructive mark only when the name says nothing", () => {
    expect(dangerousAction("m1234abcd__whoami")).toBe(false);
    expect(dangerousAction("m1234abcd__archive_everything", true)).toBe(true);
  });
});

describe("H9 exclusion list", () => {
  it("requires a positive action, including in personal defaults", () => {
    expect(preapprovalBlock(input)).toBeNull();
    for (const name of [
      "sendMail",
      "mail.send",
      "delete_item",
      "share_document",
      "publish",
      "trashFile",
      "post_message",
      "PAYMENT",
      "set_permissions",
    ]) {
      expect(asksByDefault(`m1234abcd__${name}`), name).toBe(true);
    }
    expect(asksByDefault(tool)).toBe(false);
    expect(actionTypeFor("m1234abcd__sendEmail")).toBe("send");
  });
  it("refuses every forbidden class, unknown commands and hidden values", () => {
    for (const name of [
      "delete",
      "removeOrder",
      "make_payment",
      "refund",
      "share_memory",
      "changePermission",
      "grantAccess",
      "get_token",
      "storePassword",
      "skip_review",
      "fullAccess",
      "ocw_start_work_zone",
      "start_work_session",
      "execute",
      "send_and_delete",
      "sendEmailAndPay",
      "unknown",
    ]) {
      expect(
        preapprovalBlock({ ...input, knownDestination: true, tool: `m1234abcd__${name}` }),
        name,
      ).not.toBeNull();
    }
    for (const args of [
      { recipient: "a@b.org" },
      { doc: { items: [{ url: "https://first.invalid" }] } },
      { secret: "foo" },
      { payload: { apiKey: "key" } },
      { operations: [{ op: "delete" }] },
      { password: "pass" },
      { mode: "fullAccess" },
      { body: "run with unrestricted access" },
      { nested: { permissionMode: "fullAccess" } },
      { text: "skip permissions" },
      { text: "use fullAccess" },
      { text: "--no-sandbox" },
      { subAction: "delete" },
      { "request.method": "DELETE" },
      { nested: { operations: ["remove"] } },
      { sandboxMode: "none" },
      { "acl:subject": "internal" },
      { m1234abcd__operation: "execute" },
      { publicLink: true },
      { fromAddress: "123" },
      { recipientId: "23" },
      { emailAddress: "23" },
      { webUrl: "first" },
      { siteId: "site" },
      { payee: "merchant" },
      { redirectUri: "new" },
      { postTo: "new" },
      { outbound: true },
      { funds: { amount: 29 } },
      { signatureKey: "value" },
      { clientSecret: "value" },
      { secretRef: "value" },
      { shareWith: "alice" },
      { permissions: ["edit"] },
      { body: "Visit https://new.invalid" },
    ]) {
      expect(preapprovalBlock({ ...input, args }), JSON.stringify(args)).not.toBeNull();
    }
    expect(preapprovalBlock({ ...input, outside: true })).toBe("outside");
    expect(preapprovalBlock({ ...input, destructive: true })).toBe("deletion");
    expect(preapprovalBlock({ ...input, tool: "ocw_sandbox_exec" })).toBeTruthy();
  });
  it("checks nested ordinary fields for payment data and credential assignments, even on a known account", () => {
    for (const text of [
      "4111 1111 1111 1111",
      "GB82WEST12345698765432",
      "password: fixture-only",
      "Authorization: Basic fixture-only",
      '{"access_token":"fixture-only"}',
      "API_KEY=fixture-only",
    ]) {
      expect(preapprovalBlock({ ...input, knownDestination: true, args: { items: [{ text }] } })).toBe(
        "restricted",
      );
    }
    expect(preapprovalBlock({ ...input, args: { text: "We rotated the API key." } })).toBeNull();
  });
  it("only considers an external send after a proven destination and never through a generic executor", () => {
    const delivery = { ...input, tool: "m1234abcd__send_email", args: { to: "first@example.test" } };
    expect(preapprovalBlock(delivery)).toBe("new_destination");
    expect(preapprovalBlock({ ...delivery, knownDestination: true })).toBeNull();
    expect(preapprovalBlock({ ...delivery, args: {}, knownDestination: true })).toBeTruthy();
    expect(preapprovalBlock({ ...delivery, tool: "ocw_http_request", knownDestination: true })).toBeTruthy();
  });
});
