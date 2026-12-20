import { expect, it } from "vitest";
import { observeIncoming } from "./incoming";
import { upsert } from "./testing";

it("normalizes all direct entries, including a non-first offline stop and trusted PN/LID", () => {
  const batch = upsert("one", "BAJA", "three");
  const a = observeIncoming(batch, true);
  expect(a.map((i) => i.text)).toEqual(["one", "BAJA", "three"]);
  expect(a[0]).toMatchObject({ peer: "10001@s.whatsapp.net", alias: "10001@lid", source: "live" });
  expect(observeIncoming({ ...batch, type: "append" }, true).map((i) => i.source)).toEqual([
    "offline",
    "offline",
    "offline",
  ]);
  expect(observeIncoming({ ...batch, requestId: "recovery" }, true).map((i) => i.source)).toEqual([
    "recovered",
    "recovered",
    "recovered",
  ]);
  expect(observeIncoming(batch, false).every((i) => i.source === "offline")).toBe(true);
  expect(observeIncoming({ messages: batch.messages }, true)).toEqual([]);
});
it("never flattens wrapped, business, bot, guest, historical, quoted, group, edit or media data", () => {
  const message = upsert("hi").messages[0];
  if (!message) throw new Error();
  const invalid = [
    ...[
      "10001@g.us",
      "status@broadcast",
      "10001@newsletter",
      "10001@bot",
      "10001@hosted",
      "10001@guest",
      "10001@broadcast",
      "10001:2@s.whatsapp.net",
    ].map((remoteJid) => ({ key: { ...message.key, remoteJid } })),
    { key: { ...message.key, fromMe: true } },
    { key: { ...message.key, participant: "10002@s.whatsapp.net" } },
    { key: { ...message.key, isViewOnce: true } },
    { key: { ...message.key, id: 123456 } },
    { verifiedBizName: "Shop" },
    { bizPrivacyStatus: 1 },
    { broadcast: true },
    { participant: "guest" },
    { messageStubType: 1 },
    ...[
      "protocolMessage",
      "reactionMessage",
      "buttonsResponseMessage",
      "imageMessage",
      "editedMessage",
      "viewOnceMessage",
      "ephemeralMessage",
    ].map((k) => ({ message: { [k]: {}, conversation: "x" } })),
    {
      message: { extendedTextMessage: { text: "x", contextInfo: { quotedMessage: { conversation: "y" } } } },
    },
    { message: { extendedTextMessage: { text: "x", endCardTiles: [{ title: "preview" }] } } },
    { message: { extendedTextMessage: { text: "x", endCardTiles: {} } } },
    { message: { extendedTextMessage: { text: "x", unexpected: [] } } },
    { message: { conversation: "x".repeat(4097) } },
    { message: { conversation: "💬".repeat(1800) } },
    { message: { conversation: "\ud800" } },
  ];
  expect(
    observeIncoming({ type: "notify", messages: invalid.map((p) => ({ ...message, ...p })) }, true),
  ).toEqual([]);
});

it("respects the sender's own direct refusal in a reply but never reads the quoted text as a control", () => {
  const entry = upsert("Hi").messages[0];
  if (!entry) throw Error();
  const reply = (text: string, quoted: string, fields: Record<string, unknown> = {}) =>
    observeIncoming(
      {
        type: "append",
        messages: [
          {
            ...entry,
            message: {
              extendedTextMessage: {
                text,
                contextInfo: { quotedMessage: { conversation: quoted }, ...fields },
              },
            },
          },
        ],
      },
      true,
    );
  expect(reply("BAJA", "Another question").map((r) => r.text)).toEqual(["BAJA"]);
  expect(reply("PERSONA", "BAJA").map((r) => r.text)).toEqual(["PERSONA"]);
  expect(reply("ALTA", "BAJA")).toEqual([]);
  expect(reply("Ticket", "BAJA")).toEqual([]);
  expect(reply("BAJA", "Ticket", { isForwarded: true })).toEqual([]);
});
it("keeps direct opt-outs with incidental metadata and rejects redistributed or untrusted opt-ins", () => {
  const entry = upsert("Hi").messages[0];
  if (!entry) throw Error();
  const observe = (text: string, contextInfo: object) =>
    observeIncoming(
      {
        type: "append",
        messages: [{ ...entry, message: { extendedTextMessage: { text, contextInfo } } }],
      },
      true,
    );
  for (const own of ["BAJA", "PERSONA"]) {
    expect(observe(own, { expiration: 86400, mentionedJid: [] })).toMatchObject([
      { text: own, source: "offline" },
    ]);
    for (const extra of [
      { isForwarded: true },
      { forwardingScore: 1 },
      { forwardedNewsletterMessageInfo: {} },
      { businessMessageForwardInfo: {} },
    ])
      expect(observe(own, extra)).toEqual([]);
  }
  expect(observe("ALTA", { expiration: 86400 })).toEqual([]);
  expect(observe("Hi", { quotedMessage: { conversation: "BAJA" } })).toEqual([]);
});
