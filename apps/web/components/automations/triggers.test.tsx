import type {
  Automation,
  AutomationTargetOptions,
  Mailbox,
  VaultItem,
  WebhookDelivery,
  WebhookEndpoint,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { automationErrorText, automationKeys, runReasonSentence } from "@/lib/automation-queries";
import {
  curlExample,
  deliveryView,
  EMPTY_INBOUND,
  EMPTY_MAILBOX,
  effectiveInboundAction,
  graceText,
  inboundErrors,
  inboundOf,
  liveValueText,
  mailboxConfigOf,
  mailboxErrors,
  mailboxStatusLine,
  mailboxTestText,
  mailHostAllowed,
  pointerError,
  rejectionNotice,
  secretSetText,
  triggerKeys,
} from "@/lib/automation-trigger-queries";
import { botKeys } from "@/lib/bots-queries";
import { keychainKeys } from "@/lib/keychain-queries";
import {
  boardDateLineOf,
  createRequestOf,
  editorSectionsOf,
  namedTargetOf,
  targetNamesOf,
  triggerOf,
} from "./automation-editor-sheet";
import {
  BoardDateFields,
  type BoardDateValue,
  boardDateBoardsOf,
  boardDateErrorOf,
  boardDateErrors,
  boardDatePreview,
  boardDateTargetOf,
  defaultBoardDate,
} from "./board-date-fields";
import { InboundMapping } from "./inbound-mapping";
import { MailboxPanel } from "./mailbox-panel";
import { MODEL_DEFAULT, ModelField, modelFieldStateOf, modelOf, modelOptionsOf } from "./model-field";
import { EMPTY_TARGET, TargetPicker } from "./target-picker";
import { TriggerStep } from "./trigger-step";
import { WebhookEndpointPanel } from "./webhook-endpoint-panel";
import { WhenKind } from "./when-kind";

/**
 * The trigger UI (07.6-18, AUTO-02, D-02, D-07, R3, R4, R8, UI-SPEC Surfaces 2-4): JSON-pointer mapping with live
 * values, the rejection notice, the deliveries' lines, the mailbox test results and statuses, the What happens rules,
 * and the secrecy of the panels. Static markup in node; the browser flows are in e2e/tests/automation-triggers.spec.ts.
 */

const ID = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const CONV = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60";
const ME = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e61";
const MSG = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e62";
const KEY = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e63";
const NOW = Date.parse("2026-10-08T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function render(node: ReactNode, seed?: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], { user: { id: ME, name: "Víctor Ruiz" }, organization: { id: ID } });
  seed?.(qc);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const delivery = (patch: Partial<WebhookDelivery>): WebhookDelivery => ({
  id: MSG,
  receivedAt: ago(3),
  result: "accepted",
  reason: null,
  duplicateCount: 0,
  link: null,
  ...patch,
});

const endpoint = (patch: Partial<WebhookEndpoint> = {}): WebhookEndpoint => ({
  publicId: "7QK2M9XW4R7QK2M9XW4R7QK2M9",
  url: "https://ocw.acme.com/api/v1/hooks/7QK2M9XW4R7QK2M9XW4R7QK2M9",
  secretSetAt: "2026-10-08T12:00:00.000Z",
  previousValidUntil: null,
  lastRejectedAt: null,
  lastRejectedReason: null,
  deliveries: [],
  lastPayload: null,
  ...patch,
});

const mailbox = (patch: Partial<Mailbox> = {}): Mailbox => ({
  vaultItemId: KEY,
  vaultItemName: "Ops mailbox",
  host: "imap.acme.com",
  port: 993,
  folder: "INBOX",
  pollIntervalMinutes: 10,
  status: "active",
  lastPolledAt: ago(3),
  lastNewCount: 2,
  lastErrorCode: null,
  ...patch,
});

function automation(patch: Partial<Automation> = {}): Automation {
  return {
    id: ID,
    name: "Shopify orders",
    actionKind: "agent_turn",
    agent: { id: ID, displayName: "Ops helper", personal: false },
    runAs: { id: ME, displayName: "Víctor Ruiz" },
    instructions: "Read each order.",
    trigger: {
      kind: "webhook",
      schedule: null,
      webhook: { publicId: "7QK2M9XW4R7QK2M9XW4R7QK2M9", url: "https://ocw.acme.com/api/v1/hooks/x" },
      mailbox: null,
    },
    target: { kind: "board", conversationId: CONV, columnId: CONV, label: "orders board · Intake" },
    inbound: { action: "board_card", askBot: true, config: {} },
    maxRunsPerDay: 24,
    status: "active",
    pausedBy: null,
    pausedAt: null,
    consecutiveFailures: 0,
    nextRunAt: null,
    lastRun: null,
    inboundToday: 0,
    version: 1,
    createdAt: ago(60),
    updatedAt: ago(60),
    viewerCan: ["edit", "run", "pause", "delete"],
    ...patch,
  };
}

function basicKey(patch: Partial<VaultItem> = {}): VaultItem {
  return {
    id: KEY,
    scope: "personal",
    unitId: null,
    ownerUserId: ME,
    name: "Ops mailbox",
    handle: "ops_mailbox",
    kind: "basic",
    injection: { header: "Authorization", scheme: "basic" },
    allowedHosts: ["imap.acme.com"],
    allowedPathPrefix: null,
    tokenUrl: null,
    hasValue: true,
    revision: 1,
    valueUpdatedAt: ago(60),
    agentIds: [],
    createdAt: ago(60),
    updatedAt: ago(60),
    lastUsedAt: null,
    ...patch,
  } as VaultItem;
}

describe("JSON-pointer mapping (UI-SPEC Surface 3)", () => {
  it("accepts RFC 6901 pointers and words a bad one", () => {
    expect(pointerError("")).toBe(null);
    expect(pointerError("  ")).toBe(null);
    expect(pointerError("/order/name")).toBe(null);
    expect(pointerError("/a~0b/~1c/0")).toBe(null);
    expect(pointerError("order/name")).toBe("Use a JSON pointer like /order/name");
    expect(pointerError("/a~2")).toBe("Use a JSON pointer like /order/name");
    expect(inboundErrors({ ...EMPTY_INBOUND, titlePointer: "name", bodyPointer: "/ok" })).toEqual({
      titlePointer: "Use a JSON pointer like /order/name",
    });
  });

  it("live values: plain text in curly quotes, at most 80 characters, `no value` when nothing is there", () => {
    const payload = { order: { name: "#1001", id: 450789, note: "x".repeat(100), empty: null, tags: ["a"] } };
    expect(liveValueText(payload, "/order/name")).toBe("“#1001”");
    expect(liveValueText(payload, "/order/id")).toBe("“450789”");
    expect(liveValueText(payload, "/order/tags")).toBe('“["a"]”');
    const long = liveValueText(payload, "/order/note") ?? "";
    expect(long).toBe(`“${"x".repeat(80)}…”`);
    expect(liveValueText(payload, "/order/missing")).toBe("no value");
    expect(liveValueText(payload, "/order/empty")).toBe("no value");
    expect(liveValueText(payload, "")).toBe(null);
    expect(liveValueText(payload, "order")).toBe(null);
    // HTML in a payload is text, never markup.
    expect(liveValueText({ t: "<b>hi</b>" }, "/t")).toBe("“<b>hi</b>”");
  });

  it("the mapping shows `Send a test event to preview values.` before any delivery, then the live values", () => {
    const value = { ...EMPTY_INBOUND, titlePointer: "/order/name" };
    const before = text(
      render(<InboundMapping value={value} onChange={() => undefined} errors={{}} payload={null} />),
    );
    expect(before).toContain("Map the payload (optional)");
    expect(before).toContain("Send a test event to preview values.");
    expect(before).not.toContain("“");

    const html = render(
      <InboundMapping
        value={value}
        onChange={() => undefined}
        errors={{ bodyPointer: "Use a JSON pointer like /order/name" }}
        payload={{ order: { name: "#1001" } }}
      />,
    );
    expect(text(html)).toContain("“#1001”");
    expect(text(html)).toContain("Values come from the last delivery. Leave empty to use the whole payload.");
    expect(text(html)).toContain("Use a JSON pointer like /order/name");
    expect(html).not.toContain("Send a test event to preview values.");
    expect(html).toContain('data-testid="mapping-title-value"');
    // A payload's markup is escaped text.
    const hostile = render(
      <InboundMapping
        value={value}
        onChange={() => undefined}
        errors={{}}
        payload={{ order: { name: "<img src=x onerror=alert(1)>" } }}
      />,
    );
    expect(hostile).not.toContain("<img");
    // A manager reads deliveries without their payload: no preview, and no "send a test event".
    const manager = text(
      render(
        <InboundMapping value={value} onChange={() => undefined} errors={{}} payload={null} delivered />,
      ),
    );
    expect(manager).toContain("Leave empty to use the whole payload.");
    expect(manager).not.toContain("Send a test event");
  });
});

describe("What happens (UI-SPEC Surface 2)", () => {
  it("the inbound action follows the delivery target", () => {
    expect(effectiveInboundAction(EMPTY_INBOUND, "board")).toBe("board_card");
    expect(effectiveInboundAction({ ...EMPTY_INBOUND, action: "post" }, "board")).toBe("post");
    expect(effectiveInboundAction({ ...EMPTY_INBOUND, action: "board_card" }, "channel")).toBe("post");
    expect(effectiveInboundAction(EMPTY_INBOUND, "dm")).toBe("post");
  });

  it("the inbound rule sends only the pointers that are set", () => {
    expect(
      inboundOf({ ...EMPTY_INBOUND, titlePointer: " /order/name ", threadKeyPointer: "/order/id" }, "board"),
    ).toEqual({
      action: "board_card",
      askBot: true,
      config: { titlePointer: "/order/name", threadKeyPointer: "/order/id" },
    });
    expect(inboundOf({ ...EMPTY_INBOUND, askBot: false }, "channel")).toEqual({
      action: "post",
      askBot: false,
      config: {},
    });
  });

  const base = {
    triggerKind: "webhook" as const,
    schedule: {
      preset: "weekly" as const,
      everyMinutes: 10,
      minute: "00",
      time: "17:00",
      days: [5],
      monthDay: "1",
      cron: "",
      timeZone: "Europe/Madrid",
    },
    setTriggerKind: () => undefined,
    setSchedule: () => undefined,
    scheduleErrors: {},
    preview: { state: "idle" as const },
    disabled: false,
    inbound: EMPTY_INBOUND,
    setInbound: () => undefined,
    botName: "Ops helper",
  };

  it("a new webhook: the URL line, the mapping, Create a board card and Ask Ops helper to read it", () => {
    const html = render(
      <TriggerStep form={{ ...base, targetKind: "board" }} canWebhook lastSave={null} mode="new" />,
    );
    const t = text(html);
    expect(t).toContain("The URL and signing secret appear after you create the automation.");
    expect(t).toContain("Map the payload (optional)");
    expect(t).toContain("What happens");
    expect(t).toContain("Create a board card");
    expect(t).toContain("Each item becomes a card in the column you pick.");
    expect(t).toContain("Post it in a thread");
    expect(t).toContain("Ask Ops helper to read it");
    expect(t).toContain(
      "Ops helper reads the item and answers in its thread. It can't take actions on outside content without approval.",
    );
    const card = /data-testid="inbound-action-board_card"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(card).toMatch(/<input[^>]*checked/);
  });

  it("a channel offers only a thread; a DM only the DM", () => {
    const channel = text(
      render(<TriggerStep form={{ ...base, targetKind: "channel" }} canWebhook lastSave={null} mode="new" />),
    );
    expect(channel).toContain("Post it in a thread");
    expect(channel).toContain(
      "Each item starts a thread in the channel. Replies about the same item go to the same thread.",
    );
    expect(channel).not.toContain("Create a board card");
    const dm = text(
      render(<TriggerStep form={{ ...base, targetKind: "dm" }} canWebhook lastSave={null} mode="new" />),
    );
    expect(dm).toContain("Post it in your DM");
    expect(dm).not.toContain("Post it in a thread");
  });

  it("mail: the mailbox panel and What happens, no mapping (subject → title, text → body)", () => {
    const html = render(
      <TriggerStep
        form={{ ...base, triggerKind: "mail", targetKind: "channel", mailbox: EMPTY_MAILBOX }}
        canWebhook
        lastSave={null}
        mode="new"
      />,
      (qc) => qc.setQueryData(keychainKeys.list, { personal: [basicKey()], unit: [], manageableUnits: [] }),
    );
    expect(html).toContain('data-testid="mailbox-panel"');
    expect(text(html)).toContain("What happens");
    expect(text(html)).not.toContain("Map the payload");
  });
});

describe("the webhook panel (UI-SPEC Surface 3, R4)", () => {
  it("rejection notices per reason, only when newer than the last acceptance", () => {
    const rejected = (reason: WebhookEndpoint["lastRejectedReason"], at = ago(12)) =>
      rejectionNotice(endpoint({ lastRejectedAt: at, lastRejectedReason: reason }), NOW);
    expect(rejected("signature")).toBe(
      "Last rejected 12 minutes ago: the signature didn't match. Check that the sender uses the current secret.",
    );
    expect(rejected("timestamp")).toBe(
      "Last rejected 12 minutes ago: the timestamp was more than 5 minutes off. Check the sender's clock.",
    );
    expect(rejected("too_large")).toBe("Last rejected 12 minutes ago: the payload was over 64 KB.");
    expect(rejected("rate_limited")).toBe(
      "Last rejected 12 minutes ago: too many requests (over 60 a minute).",
    );
    expect(rejectionNotice(endpoint(), NOW)).toBe(null);
    // An acceptance after the rejection hides it; one before it does not.
    const later = endpoint({
      lastRejectedAt: ago(12),
      lastRejectedReason: "signature",
      deliveries: [delivery({ receivedAt: ago(3) })],
    });
    expect(rejectionNotice(later, NOW)).toBe(null);
    const earlier = endpoint({
      lastRejectedAt: ago(12),
      lastRejectedReason: "signature",
      deliveries: [delivery({ receivedAt: ago(30) })],
    });
    expect(rejectionNotice(earlier, NOW)).toMatch(/^Last rejected 12 minutes ago: the signature/);
  });

  it("deliveries: Accepted with the card or the thread, Duplicate, Not run with the reason", () => {
    const ctx = { prefix: "EXP", namingRule: "{prefix}-{seq:0000} · {summary}", automation: automation() };
    const card = deliveryView(
      delivery({ link: { conversationId: CONV, messageId: MSG, threadRootId: null, cardNumber: "42" } }),
      ctx,
    );
    expect(card).toMatchObject({ label: "Accepted", tone: "done", text: "Created card EXP-0042 in orders" });
    expect(card.href).toBe(`/chat/${CONV}?thread=${MSG}`);
    const channel = automation({
      target: { kind: "channel", conversationId: CONV, label: "#sales" },
      inbound: { action: "post", askBot: true, config: {} },
    });
    const posted = deliveryView(
      delivery({ link: { conversationId: CONV, messageId: MSG, threadRootId: null, cardNumber: null } }),
      { ...ctx, automation: channel },
    );
    expect(posted).toMatchObject({ label: "Accepted", text: "Posted in #sales" });
    expect(posted.href).toBe(`/chat/${CONV}?thread=${MSG}&m=${MSG}`);
    expect(deliveryView(delivery({ result: "duplicate", duplicateCount: 1 }), ctx)).toMatchObject({
      label: "Duplicate",
      tone: "muted",
      text: "Already received; nothing new",
      href: null,
    });
    expect(deliveryView(delivery({ result: "not_run", reason: "paused" }), ctx)).toMatchObject({
      label: "Not run",
      text: "Received while paused; not run",
    });
    expect(deliveryView(delivery({ result: "not_run", reason: "hourly_cap" }), ctx).text).toBe(
      "Too many incoming items this hour.",
    );
    expect(deliveryView(delivery({ result: "not_run", reason: "automation_inactive" }), ctx).text).toBe(
      "Not run.",
    );
    // No prefix on the board: the plain number.
    expect(
      deliveryView(
        delivery({ link: { conversationId: CONV, messageId: MSG, threadRootId: null, cardNumber: "7" } }),
        { ...ctx, prefix: null, namingRule: null },
      ).text,
    ).toBe("Created card 7 in orders");
  });

  it("the secret line, the grace line and the curl example", () => {
    expect(secretSetText("2026-10-08T12:00:00.000Z")).toBe("Set Oct 8 · shown once");
    expect(graceText("2026-10-09T12:05:00.000Z")).toMatch(
      /^Previous secret also valid until Oct 9, \d{1,2}:05 [AP]M\.$/,
    );
    const curl = curlExample("https://ocw.acme.com/api/v1/hooks/ABC");
    expect(curl).toContain("curl -X POST https://ocw.acme.com/api/v1/hooks/ABC");
    expect(curl).toContain('-H "webhook-id: msg_');
    expect(curl).toContain('-H "webhook-signature: v1,');
    expect(curl).not.toContain("whsec_");
  });

  it("renders the URL, the locked secret, deliveries, the rejection notice, and never a secret", () => {
    const ep = endpoint({
      previousValidUntil: "2026-10-09T12:05:00.000Z",
      lastRejectedAt: new Date(Date.now() - 60_000).toISOString(),
      lastRejectedReason: "signature",
      deliveries: [
        delivery({
          receivedAt: new Date(Date.now() - 3_600_000).toISOString(),
          link: { conversationId: CONV, messageId: MSG, threadRootId: null, cardNumber: "42" },
        }),
        delivery({ receivedAt: new Date(Date.now() - 120_000).toISOString(), result: "duplicate" }),
      ],
      lastPayload: { order: { name: "#1001" } },
    });
    const html = render(
      <WebhookEndpointPanel
        automation={automation()}
        inbound={{ ...EMPTY_INBOUND, titlePointer: "/order/name" }}
        onInbound={() => undefined}
        errors={{}}
        canRotate
        disabled={false}
      />,
      (qc) => qc.setQueryData(triggerKeys.webhook(ID), ep),
    );
    const t = text(html);
    expect(html).toContain('data-testid="webhook-url"');
    expect(html).toContain(ep.url);
    expect(t).toContain("Set Oct 8 · shown once");
    expect(t).toContain("Rotate secret");
    expect(t).toMatch(/Previous secret also valid until Oct 9/);
    expect(t).toContain("How to send events");
    expect(t).toContain("Recent deliveries");
    expect(t).toContain("Accepted");
    expect(t).toContain("Duplicate");
    expect(t).toContain("Already received; nothing new");
    expect(t).toContain("the signature didn't match");
    expect(t).toContain("“#1001”");
    expect(html).not.toContain("whsec_");
    expect(html.match(/data-testid="webhook-delivery"/g)?.length).toBe(2);
  });

  it("no deliveries: the dashed empty line; without the right to rotate there is no Rotate", () => {
    const html = render(
      <WebhookEndpointPanel
        automation={automation()}
        inbound={EMPTY_INBOUND}
        onInbound={() => undefined}
        errors={{}}
        canRotate={false}
        disabled
      />,
      (qc) => qc.setQueryData(triggerKeys.webhook(ID), endpoint()),
    );
    expect(text(html)).toContain("No deliveries yet. Send a test event from the other app.");
    expect(text(html)).not.toContain("Rotate secret");
  });
});

describe("the mailbox (UI-SPEC Surface 4, R8)", () => {
  const ctx = { folder: "INBOX", host: "imap.acme.com", port: 993, key: "Ops mailbox" };

  it("test results in words", () => {
    expect(mailboxTestText({ ok: true, messages: 1284 }, ctx)).toBe("Connected. INBOX has 1,284 messages.");
    expect(mailboxTestText({ ok: true, messages: 0 }, ctx)).toBe("Connected. INBOX has 0 messages.");
    expect(mailboxTestText({ ok: false, code: "auth_failed" }, ctx)).toBe(
      "Sign-in failed. Check the username and app password in Keychain.",
    );
    expect(mailboxTestText({ ok: false, code: "unreachable" }, ctx)).toBe(
      "Couldn't reach imap.acme.com:993.",
    );
    expect(mailboxTestText({ ok: false, code: "host_not_allowed" }, ctx)).toBe(
      "imap.acme.com isn't an allowed host for “Ops mailbox”.",
    );
    expect(mailboxTestText({ ok: false, code: "folder_missing" }, ctx)).toBe(
      "The folder “INBOX” doesn't exist.",
    );
    expect(mailboxTestText({ ok: false, code: "certificate" }, ctx)).toBe(
      "The server's certificate isn't valid for imap.acme.com.",
    );
    expect(mailboxTestText({ ok: false, code: "unknown" }, ctx)).toBe("Couldn't connect. Try again.");
  });

  it("statuses in words", () => {
    expect(mailboxStatusLine(mailbox(), NOW)).toEqual({
      tone: "done",
      text: "Checked 3 minutes ago · 2 new messages",
    });
    expect(mailboxStatusLine(mailbox({ lastNewCount: 1 }), NOW).text).toBe(
      "Checked 3 minutes ago · 1 new message",
    );
    expect(mailboxStatusLine(mailbox({ lastNewCount: 0 }), NOW).text).toBe(
      "Checked 3 minutes ago · no new mail",
    );
    expect(mailboxStatusLine(mailbox({ lastPolledAt: null }), NOW).text).toBe("Not checked yet.");
    expect(mailboxStatusLine(mailbox({ status: "auth_failed" }), NOW)).toEqual({
      tone: "failed",
      text: "Sign-in failed 3 minutes ago. Update the password in Keychain.",
    });
    expect(mailboxStatusLine(mailbox({ status: "unreachable" }), NOW)).toEqual({
      tone: "warning",
      text: "Couldn't reach imap.acme.com 3 minutes ago. Tandem keeps trying.",
    });
    expect(mailboxStatusLine(mailbox({ status: "paused" }), NOW)).toEqual({
      tone: "muted",
      text: "Paused with the automation.",
    });
  });

  it("allowed hosts: exact host or a *. subdomain, the pattern's port or 993", () => {
    expect(mailHostAllowed(["imap.acme.com"], "imap.acme.com", 993)).toBe(true);
    expect(mailHostAllowed(["imap.acme.com"], "IMAP.acme.com ", 993)).toBe(true);
    expect(mailHostAllowed(["imap.acme.com"], "imap.acme.com", 143)).toBe(false);
    expect(mailHostAllowed(["greenmail:4294"], "greenmail", 4294)).toBe(true);
    expect(mailHostAllowed(["*.acme.com"], "imap.acme.com", 993)).toBe(true);
    expect(mailHostAllowed(["*.acme.com"], "acme.com", 993)).toBe(false);
    expect(mailHostAllowed(["other.com"], "imap.acme.com", 993)).toBe(false);
  });

  it("the config is sent only when complete; no credential field exists", () => {
    expect(mailboxConfigOf(EMPTY_MAILBOX)).toBe(null);
    const v = {
      vaultItemId: KEY,
      host: " imap.acme.com ",
      port: "993",
      folder: " INBOX ",
      pollIntervalMinutes: 5 as const,
    };
    expect(mailboxConfigOf(v)).toEqual({
      vaultItemId: KEY,
      host: "imap.acme.com",
      port: 993,
      folder: "INBOX",
      pollIntervalMinutes: 5,
    });
    expect(mailboxErrors({ ...v, port: "0" }).port).toBe("Use a port from 1 to 65535");
    expect(mailboxErrors({ ...v, host: "" }).host).toBe("Enter the server, like imap.example.com");
    expect(mailboxErrors({ ...v, vaultItemId: "" }).vaultItemId).toBe("Pick a key");
    expect(mailboxErrors({ ...v, folder: "" }).folder).toBe("Enter a folder");
    expect(mailboxErrors(v)).toEqual({});
  });

  it("no Username & password keys: the line and the Keychain link instead of the select", () => {
    const html = render(
      <MailboxPanel
        value={EMPTY_MAILBOX}
        onChange={() => undefined}
        errors={{}}
        automation={null}
        disabled={false}
      />,
      (qc) =>
        qc.setQueryData(keychainKeys.list, {
          personal: [basicKey({ kind: "api_key" })],
          unit: [],
          manageableUnits: [],
        }),
    );
    const t = text(html);
    expect(t).toContain("You have no username and password keys.");
    expect(html).toMatch(/href="\/settings\/keychain"[^>]*>Add one in Keychain/);
    expect(t).toContain(
      "Tandem only reads new mail that arrives after you save. It never marks, moves or deletes messages.",
    );
  });

  it("a server outside the key's hosts says so, with the Keychain link; saved, the status line shows", () => {
    const html = render(
      <MailboxPanel
        value={{ ...EMPTY_MAILBOX, vaultItemId: KEY, host: "mail.other.com" }}
        onChange={() => undefined}
        errors={{}}
        automation={automation({
          trigger: { kind: "mail", schedule: null, webhook: null, mailbox: mailbox() },
        })}
        disabled={false}
      />,
      (qc) => {
        qc.setQueryData(keychainKeys.list, { personal: [basicKey()], unit: [], manageableUnits: [] });
        qc.setQueryData(triggerKeys.mailbox(ID), mailbox());
      },
    );
    const t = text(html);
    expect(t).toContain("Add mail.other.com to the allowed hosts of “Ops mailbox” in Keychain.");
    expect(html).toContain('data-testid="mailbox-status"');
    expect(t).toMatch(/Checked .* · 2 new messages/);
  });
});

// ---------------------------------------------------------------- 07.24-38: Before a date (D-17, D-27, D-34)

describe("Before a date on a board's date field (07.24 D-17, D-27, D-34; UI-SPEC § 8.2)", () => {
  const BOT = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e70";
  const INSPECTIONS = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e71";
  const FLEET = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e72";
  const SALES = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e73";
  const MADRID = "Europe/Madrid";
  const INSPECTION = { key: "inspection", label: "Inspection date" };
  const boardOption = (patch: Partial<Conversation> = {}): Conversation => ({
    conversationId: INSPECTIONS,
    name: "Inspections",
    layout: "board",
    disabledReason: null,
    columns: [],
    dateFields: [INSPECTION],
    ...patch,
  });
  type Conversation = AutomationTargetOptions["conversations"][number];
  const OPTIONS: Conversation[] = [
    boardOption(),
    boardOption({ conversationId: FLEET, name: "Fleet", dateFields: [] }),
    boardOption({ conversationId: SALES, name: "sales", layout: "text", dateFields: undefined }),
  ];
  const value = (patch: Partial<BoardDateValue> = {}): BoardDateValue => ({
    ...defaultBoardDate(MADRID),
    boardId: INSPECTIONS,
    fieldKey: "inspection",
    offsetDays: "5",
    time: "09:00",
    ...patch,
  });
  const fields = (
    props: Partial<Parameters<typeof BoardDateFields>[0]> = {},
    conversations: Conversation[] = OPTIONS,
  ) =>
    render(
      <BoardDateFields
        value={value()}
        onChange={() => undefined}
        agentId={BOT}
        agentName="Nova"
        personal={false}
        errors={{}}
        {...props}
      />,
      (qc) => qc.setQueryData(automationKeys.targets(BOT), { conversations }),
    );

  it("When offers Once, Repeats and Before a date", () => {
    const html = render(<WhenKind value="board_date" onChange={() => undefined} />);
    expect([...html.matchAll(/data-value="([a-z_]+)"/g)].map((m) => m[1])).toEqual([
      "once",
      "repeats",
      "board_date",
    ]);
    const card = /<label[^>]*data-value="board_date"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(text(card)).toBe("Before a date");
    expect(card).toMatch(/<input[^>]*checked/);
  });

  it("lists the readable boards, the chosen board's date fields, days before, the time and the preview", () => {
    const html = fields();
    expect(html).toContain('data-testid="board-date-fields"');
    for (const id of [
      "board-date-board",
      "board-date-field",
      "board-date-offset",
      "board-date-time",
      "board-date-preview",
    ])
      expect(html).toContain(`data-testid="${id}"`);
    // Boards only (a channel is not a date source), both readable boards listed.
    expect(boardDateBoardsOf(OPTIONS, { personal: false, bot: "Nova" }).map((b) => b.label)).toEqual([
      "Inspections",
      "Fleet",
    ]);
    const t = text(html);
    expect(t).toContain("Inspections");
    expect(t).toContain("Inspection date");
    expect(t).toContain("days before");
    expect(t).toContain(
      "Every day at 09:00, Nova checks «Inspections» for cards whose «Inspection date» is in 5 days and runs once for each card.",
    );
    expect(t).toContain("Up to 50 cards a day. A card whose date moves is checked again.");
    expect(html).toMatch(
      /data-testid="board-date-offset"[^>]*inputMode="numeric"|inputMode="numeric"[^>]*data-testid="board-date-offset"/,
    );
    expect(html).toMatch(
      /<input[^>]*type="time"[^>]*data-testid="board-date-time"|data-testid="board-date-time"[^>]*type="time"/,
    );
    expect(html).toContain('data-testid="board-date-zone"');
  });

  it("the preview in words: N days, today, and the reminder variant", () => {
    const base = {
      agent: "Nova",
      board: "Inspections",
      field: "Inspection date",
      offsetDays: 5,
      time: "09:00",
    };
    expect(boardDatePreview(base)).toBe(
      "Every day at 09:00, Nova checks «Inspections» for cards whose «Inspection date» is in 5 days and runs once for each card.",
    );
    expect(boardDatePreview({ ...base, offsetDays: 0 })).toBe(
      "Every day at 09:00, Nova checks «Inspections» for cards whose «Inspection date» is today and runs once for each card.",
    );
    expect(boardDatePreview({ ...base, reminder: true })).toBe(
      "Every day at 09:00, Nova checks «Inspections» for cards whose «Inspection date» is in 5 days and reminds you once for each card.",
    );
    const reminder = text(fields({ reminder: true }));
    expect(reminder).toContain("… and reminds you once for each card.".slice(2));
  });

  it("a board with no date fields disables Date field with its hint; no readable board says so", () => {
    const none = fields({ value: value({ boardId: FLEET, fieldKey: "" }) });
    const trigger = /<button[^>]*data-testid="board-date-field"[^>]*>/.exec(none)?.[0] ?? "";
    expect(trigger).toMatch(/disabled|data-disabled/);
    expect(text(none)).toContain("This board has no date fields. Add one in the board's fields.");
    expect(none).not.toContain('data-testid="board-date-preview"');

    const empty = text(fields({ value: value({ boardId: "", fieldKey: "" }) }, []));
    expect(empty).toContain("You can't read any board yet.");
  });

  it("a personal agent's board is only the source: an agent_not_member board is offered enabled, without the label", () => {
    const options: Conversation[] = [boardOption({ disabledReason: "agent_not_member" })];
    const personal = boardDateBoardsOf(options, { personal: true, bot: "Nova" });
    expect(personal).toEqual([
      expect.objectContaining({ value: INSPECTIONS, label: "Inspections", disabled: false }),
    ]);
    const team = boardDateBoardsOf(options, { personal: false, bot: "Atlas" });
    expect(team).toEqual([
      expect.objectContaining({
        value: INSPECTIONS,
        label: "Inspections · Atlas isn't a member",
        disabled: true,
      }),
    ]);
    for (const reminder of [true, false]) {
      const html = fields({ personal: true, reminder }, options);
      expect(text(html)).not.toContain("isn't a member");
      expect(text(html)).toContain("Inspections");
    }
  });

  it("Before a date replaces Deliver to with one line: the card's thread (team bot) or a new chat (personal agent)", () => {
    const personal = editorSectionsOf({
      action: "agent_turn",
      personal: true,
      triggerKind: "schedule",
      whenKind: "board_date",
      targetKind: "dm",
    });
    expect(personal).toContain("board_date_line");
    expect(personal).not.toContain("deliver");
    expect(boardDateLineOf({ personal: true, action: "agent_turn" })).toBe(
      "Each card opens a new chat with you.",
    );
    expect(boardDateLineOf({ personal: true, action: "agent_turn" })).not.toBe(
      "Each run posts in the card's thread.",
    );

    const team = editorSectionsOf({
      action: "agent_turn",
      personal: false,
      triggerKind: "schedule",
      whenKind: "board_date",
      targetKind: "board",
    });
    expect(team).toEqual(["basics", "when", "board_date_line", "escalation", "run_as", "limits"]);
    expect(boardDateLineOf({ personal: false, action: "agent_turn" })).toBe(
      "Each run posts in the card's thread.",
    );

    const reminder = editorSectionsOf({
      action: "reminder",
      personal: true,
      triggerKind: "schedule",
      whenKind: "board_date",
      targetKind: "dm",
    });
    expect(reminder).toEqual(["action", "basics", "when", "reminder_line"]);
    expect(boardDateLineOf({ personal: true, action: "reminder" })).toBe(null);
  });

  it("a team bot's mention hint names the board it posts on, not the Deliver to left behind (07.24-41)", () => {
    const channel = {
      kind: "channel" as const,
      conversationId: SALES,
      columnId: "",
      threadRootMessageId: "",
      label: "",
    };
    const form = {
      triggerKind: "schedule" as const,
      whenKind: "board_date" as const,
      boardDate: value(),
      target: channel,
    };
    expect(targetNamesOf(namedTargetOf(form, false), OPTIONS).conversation).toBe("Inspections");
    // A personal agent's cards open chats with you (D-34): its DM stays the name.
    const dm = { ...channel, kind: "dm" as const, conversationId: "" };
    expect(targetNamesOf(namedTargetOf({ ...form, target: dm }, true), OPTIONS).conversation).toBe("your DM");
    // Any other When keeps the chosen Deliver to.
    expect(targetNamesOf(namedTargetOf({ ...form, whenKind: "repeats" }, false), OPTIONS).conversation).toBe(
      "#sales",
    );
  });

  it("days before: a whole number from 0 to 60", () => {
    expect(boardDateErrorOf(61)).toBe("Enter a number from 0 to 60.");
    expect(boardDateErrorOf(-1)).toBe("Enter a number from 0 to 60.");
    expect(boardDateErrorOf(0)).toBe(null);
    expect(boardDateErrorOf(60)).toBe(null);
    expect(boardDateErrorOf("")).toBe("Enter a number from 0 to 60.");
    expect(boardDateErrorOf("2.5")).toBe("Enter a number from 0 to 60.");
    expect(boardDateErrors(value({ boardId: "", fieldKey: "" }))).toEqual({
      board: "Pick a board",
      field: "Pick a date field",
    });
    expect(boardDateErrors(value({ offsetDays: "61", time: "" }))).toEqual({
      offset: "Enter a number from 0 to 60.",
      time: "Enter a time",
    });
  });

  it("the request: a board_date schedule and the board without a column, for team bots, personal agents and reminders", () => {
    const trigger = triggerOf({
      triggerKind: "schedule",
      whenKind: "board_date",
      boardDate: value(),
      once: { date: "", time: "", timeZone: MADRID },
      schedule: undefined as never,
      endsOn: "",
      mailbox: undefined as never,
    });
    expect(trigger).toStrictEqual({
      kind: "schedule",
      schedule: {
        kind: "board_date",
        fieldKey: "inspection",
        offsetDays: 5,
        time: "09:00",
        timeZone: MADRID,
      },
    });
    // Ends on (D-14) travels with a date trigger too, and only when set.
    expect(
      triggerOf({
        triggerKind: "schedule",
        whenKind: "board_date",
        boardDate: value(),
        once: { date: "", time: "", timeZone: MADRID },
        schedule: undefined as never,
        endsOn: "2027-01-01",
        mailbox: undefined as never,
      }),
    ).toStrictEqual({
      kind: "schedule",
      schedule: {
        kind: "board_date",
        fieldKey: "inspection",
        offsetDays: 5,
        time: "09:00",
        timeZone: MADRID,
        endsOn: "2027-01-01",
      },
    });
    const target = boardDateTargetOf(value());
    expect(target).toStrictEqual({ kind: "board", conversationId: INSPECTIONS });
    const base = {
      name: " Inspection prep ",
      agentId: BOT,
      instructions: " Prepare the checklist. ",
      reminderNote: "",
      trigger: trigger as never,
      target: target as never,
      maxRunsPerDay: 1,
      inbound: null,
      fromApprovalId: null,
      dmDelivery: "new_chat" as const,
    };
    const team = createRequestOf({ ...base, action: "agent_turn", personal: false });
    expect(team).toStrictEqual({
      name: "Inspection prep",
      agentId: BOT,
      instructions: "Prepare the checklist.",
      trigger,
      target: { kind: "board", conversationId: INSPECTIONS },
      maxRunsPerDay: 1,
    });
    // A personal agent's board is only the source (D-34): the same body, never a delivery choice.
    const personal = createRequestOf({ ...base, action: "agent_turn", personal: true });
    expect(personal).toStrictEqual(team);
    expect(personal).not.toHaveProperty("dmDelivery");
    // A reminder per card: the board as its source, never the DM.
    const reminder = createRequestOf({ ...base, action: "reminder", personal: true });
    expect(reminder).toStrictEqual({
      name: "Inspection prep",
      agentId: BOT,
      instructions: "",
      actionKind: "reminder",
      trigger,
      target: { kind: "board", conversationId: INSPECTIONS },
      maxRunsPerDay: 1,
    });
    // Incomplete fields send nothing.
    expect(
      triggerOf({
        triggerKind: "schedule",
        whenKind: "board_date",
        boardDate: value({ fieldKey: "" }),
        once: { date: "", time: "", timeZone: MADRID },
        schedule: undefined as never,
        endsOn: "",
        mailbox: undefined as never,
      }),
    ).toBe(null);
    expect(boardDateTargetOf(value({ boardId: "" }))).toBe(null);
  });
});

// ---------------------------------------------------------------- 07.24-38: Model per automation (D-15, D-24)

describe("Model per automation, only where the API takes one (07.24 D-15, D-24; UI-SPEC § 8.3)", () => {
  const BOT = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e80";
  const MADRID = "Europe/Madrid";
  const MOCK1 = { provider: "mock", modelId: "mock-1", label: "Mock model (E2E)", isDefault: true } as const;
  const MOCK2 = {
    provider: "openai-compatible",
    modelId: "mock-2",
    label: "Mock 2",
    isDefault: false,
  } as const;
  const CATALOG = [MOCK1, MOCK2];
  const CHOSEN = { provider: "openai-compatible", modelId: "mock-2" };
  const GONE = { provider: "openai-compatible", modelId: "gone-9" };
  const BOT_MODEL = { provider: "mock", modelId: "mock-1" };
  const NEW_CHAT_REASON = "Not with a model of its own: each run needs its own chat.";
  const NOTE = "A model of its own needs its own chat, so each run opens a new chat.";
  const modelField = (props: Partial<Parameters<typeof ModelField>[0]> = {}) =>
    render(
      <ModelField
        value={null}
        onChange={() => undefined}
        bot={{ personal: true, model: BOT_MODEL }}
        saved={null}
        targetKind="dm"
        {...props}
      />,
      (qc) => qc.setQueryData(botKeys.models, { models: CATALOG }),
    );
  const sections = (i: Partial<Parameters<typeof editorSectionsOf>[0]>) =>
    editorSectionsOf({
      action: "agent_turn",
      personal: true,
      triggerKind: "schedule",
      whenKind: "repeats",
      targetKind: "dm",
      ...i,
    });
  const request = (i: Partial<Parameters<typeof createRequestOf>[0]>) =>
    createRequestOf({
      name: "Morning summary",
      agentId: BOT,
      instructions: "Summarise my inbox.",
      action: "agent_turn",
      reminderNote: "",
      trigger: { kind: "schedule", schedule: { cron: "0 8 * * 1-5", timeZone: MADRID } },
      target: { kind: "dm" },
      maxRunsPerDay: 1,
      inbound: null,
      fromApprovalId: null,
      personal: true,
      dmDelivery: "new_chat",
      ...i,
    });

  it("sends named tools only from a human's schedule, never a reminder, proposal or inbound trigger", () => {
    const preapprovedTools = ["m1a2b3c4d__write_note"];
    expect(request({ preapprovedTools }).preapprovedTools).toEqual(preapprovedTools);
    expect(request({ preapprovedTools: [] })).not.toHaveProperty("preapprovedTools");
    expect(request({ preapprovedTools, action: "reminder" })).not.toHaveProperty("preapprovedTools");
    expect(request({ preapprovedTools, fromApprovalId: BOT })).not.toHaveProperty("preapprovedTools");
    expect(request({ preapprovedTools, trigger: { kind: "webhook" } })).not.toHaveProperty(
      "preapprovedTools",
    );
  });

  it("with the flag off there is no Model section anywhere and no request carries a model", () => {
    for (const personal of [true, false])
      for (const action of ["agent_turn", "reminder"] as const)
        for (const whenKind of ["once", "repeats", "board_date"] as const)
          for (const targetKind of ["dm", "channel", "board"])
            expect(
              sections({ personal, action, whenKind, targetKind, modelPerAutomation: false }),
            ).not.toContain("model");
    expect(sections({})).not.toContain("model");
    expect(request({ model: CHOSEN, modelPerAutomation: false })).not.toHaveProperty("model");
    expect(request({ model: CHOSEN })).not.toHaveProperty("model");
  });

  it("with the flag on, Model follows Deliver to for a personal agent's run into its chats, and nowhere else", () => {
    expect(sections({ modelPerAutomation: true })).toEqual([
      "action",
      "basics",
      "when",
      "deliver",
      "model",
      "escalation",
      "run_as",
      "limits",
    ]);
    // The API takes a model only on a personal agent's DM delivered as a new chat (400 model_needs_new_chat).
    expect(sections({ modelPerAutomation: true, personal: false, targetKind: "channel" })).not.toContain(
      "model",
    );
    expect(sections({ modelPerAutomation: true, action: "reminder" })).not.toContain("model");
    expect(sections({ modelPerAutomation: true, whenKind: "board_date" })).not.toContain("model");
    expect(sections({ modelPerAutomation: true, triggerKind: "webhook" })).not.toContain("model");
    expect(sections({ modelPerAutomation: true, whenKind: "once" })).toContain("model");
  });

  it("ModelField: the agent's model first (team bots: the bot's), then the catalog; a choice is sent as provider and id", () => {
    const html = modelField();
    expect(html).toContain('data-testid="automation-model"');
    const t = text(html);
    expect(t).toContain("The agent's model");
    expect(t).toContain(
      "Runs use this model only. If it stops being allowed, the run is skipped and you get a notice.",
    );
    expect(t).not.toContain(NOTE);
    const options = modelOptionsOf({ catalog: CATALOG, saved: null, personal: true, botModel: BOT_MODEL });
    expect(options.map((o) => o.label)).toEqual(["The agent's model", "Mock model (E2E)", "Mock 2"]);
    expect(options[0]?.caption).toBe("Mock model (E2E) · Mock");
    expect(modelOptionsOf({ catalog: CATALOG, saved: null, personal: false, botModel: null })[0]?.label).toBe(
      "The bot's model",
    );
    expect(text(modelField({ bot: { personal: false, model: BOT_MODEL }, targetKind: "channel" }))).toContain(
      "The bot's model",
    );
    expect(modelOf(options[2]?.value ?? "")).toStrictEqual(CHOSEN);
    expect(modelOf(MODEL_DEFAULT)).toBe(null);

    const chosen = request({ model: CHOSEN, modelPerAutomation: true });
    expect(chosen).toMatchObject({ model: CHOSEN, dmDelivery: "new_chat", target: { kind: "dm" } });
    expect(request({ model: null, modelPerAutomation: true })).not.toHaveProperty("model");
    // Never for a reminder, a team bot or another target, whatever the form holds.
    expect(request({ model: CHOSEN, modelPerAutomation: true, action: "reminder" })).not.toHaveProperty(
      "model",
    );
    expect(
      request({
        model: CHOSEN,
        modelPerAutomation: true,
        personal: false,
        target: { kind: "channel", conversationId: BOT },
      }),
    ).not.toHaveProperty("model");
  });

  it("a model of its own forces A new chat each run on DM targets only, with the reason and the note", () => {
    expect(modelFieldStateOf({ model: CHOSEN, targetKind: "dm" })).toMatchObject({
      forcedNewChat: NEW_CHAT_REASON,
      note: NOTE,
    });
    expect(modelFieldStateOf({ model: null, targetKind: "dm" })).toMatchObject({
      forcedNewChat: null,
      note: null,
    });
    expect(modelFieldStateOf({ model: CHOSEN, targetKind: "channel" })).toMatchObject({
      forcedNewChat: null,
      note: null,
    });
    // Before a date, each card already opens its own chat (D-34): nothing to force.
    expect(modelFieldStateOf({ model: CHOSEN, targetKind: "dm", whenKind: "board_date" })).toMatchObject({
      forcedNewChat: null,
      note: null,
    });

    const picker = render(
      <TargetPicker
        agent={{ id: BOT, displayName: "Nova", personal: true }}
        value={{ ...EMPTY_TARGET, kind: "dm" }}
        onChange={() => undefined}
        errors={{}}
        dmDelivery="same"
        onDmDeliveryChange={() => undefined}
        forcedNewChat={NEW_CHAT_REASON}
      />,
    );
    const card = (v: string) =>
      new RegExp(`<label[^>]*data-value="${v}"[\\s\\S]*?</label>`).exec(picker)?.[0] ?? "";
    expect(card("new_chat")).toMatch(/<input[^>]*checked/);
    expect(card("same")).toMatch(/<input[^>]*disabled/);
    expect(card("same")).not.toMatch(/<input[^>]*checked/);
    expect(text(card("same"))).toBe(`Always the same chat ${NEW_CHAT_REASON}`);
    expect(text(modelField({ value: CHOSEN }))).toContain(NOTE);
    expect(text(modelField({ value: CHOSEN, targetKind: "channel" }))).not.toContain(NOTE);

    // Without a model, the choice is the person's, as before.
    const free = render(
      <TargetPicker
        agent={{ id: BOT, displayName: "Nova", personal: true }}
        value={{ ...EMPTY_TARGET, kind: "dm" }}
        onChange={() => undefined}
        errors={{}}
        dmDelivery="same"
        onDmDeliveryChange={() => undefined}
      />,
    );
    expect(free).not.toContain(NEW_CHAT_REASON);
    const freeGroup =
      /<fieldset[^>]*data-testid="target-dm-delivery"[\s\S]*?<\/fieldset>/.exec(free)?.[0] ?? "";
    expect(freeGroup).toContain('data-value="same"');
    expect(freeGroup).not.toMatch(/<input[^>]*disabled/);
  });

  it("a saved model no longer allowed stays shown with (no longer allowed) and the field error", () => {
    const html = modelField({ value: GONE, saved: GONE });
    const t = text(html);
    expect(t).toContain("gone-9 (no longer allowed)");
    expect(t).toContain("Pick another model or use the agent's model.");
    expect(html).toMatch(/role="alert"[^>]*>Pick another model or use the agent(&#x27;|')s model\./);
    expect(
      modelOptionsOf({ catalog: CATALOG, saved: GONE, personal: true, botModel: BOT_MODEL }).map(
        (o) => o.label,
      ),
    ).toEqual(["The agent's model", "Mock model (E2E)", "Mock 2", "gone-9 (no longer allowed)"]);
    expect(
      modelFieldStateOf({ model: GONE, targetKind: "dm", catalog: CATALOG, personal: false }),
    ).toMatchObject({
      notAllowed: true,
      error: "Pick another model or use the bot's model.",
    });
    expect(
      modelFieldStateOf({ model: CHOSEN, targetKind: "dm", catalog: CATALOG, personal: true }),
    ).toMatchObject({
      notAllowed: false,
      error: null,
    });
    // While the catalog loads nothing is judged.
    expect(modelFieldStateOf({ model: GONE, targetKind: "dm", personal: true })).toMatchObject({
      notAllowed: false,
      error: null,
    });
  });

  it("run reasons and save refusals about the model, in words", () => {
    const ctx = { bot: "Nova", conversation: "Inspections", maxRunsPerDay: 3 };
    expect(runReasonSentence("model_not_allowed", ctx)).toBe(
      "Last run skipped: its model is no longer allowed. Edit it to pick another.",
    );
    expect(runReasonSentence("missed", ctx)).toBe("Missed while the server was down.");
    expect(runReasonSentence("board_not_readable", ctx)).toBe("You can no longer read Inspections.");
    expect(runReasonSentence("runs_per_day", ctx)).toBe("This automation reached its 3 runs for today.");
    const refusal = (code: string) =>
      automationErrorText(new ApiRequestError(400, code, "x"), { bot: "Nova", conversation: "your DM" });
    expect(refusal("model_not_allowed")).toBe("Pick another model or use the agent's model.");
    expect(refusal("model_needs_new_chat")).toBe(
      "A model of its own needs its own chat. Choose A new chat each run, or use the agent's model.",
    );
    expect(refusal("model_per_automation_off")).toBe(
      "This workspace doesn't offer a model per automation. Use the agent's model.",
    );
    expect(refusal("board_not_readable")).toBe("You can't read that board. Pick a board you can open.");
    expect(refusal("board_date_field_unknown")).toBe(
      "That board has no such date field. Pick one of its date fields.",
    );
  });
});
