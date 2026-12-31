import { expect, it } from "vitest";
import { MessagingAccountCreate, MessagingAccountEdit, messagingControl } from "./messaging";
import {
  MessagingFrameSchema,
  MessagingJid,
  PAIR_CODE_WINDOW_MS,
  PERSONAL_TRACE_V2,
  PersonalJid,
} from "./messaging-link";

it("uses the same exact human requests before routing, on the worker and in the client", () => {
  for (const word of [
    "PERSONA",
    "Person",
    "HUMAN",
    "Talk to a person",
    "Hablar con una persona",
    "  ＰＥＲＳＯＮＡ  ",
  ])
    expect(messagingControl(word)).toBe("persona");
  for (const word of ["Hello", "Personality", "ALTA later", "I wrote BAJA"])
    expect(messagingControl(word)).toBeNull();
  expect(messagingControl("  ＢＡＪＡ  ")).toBe("baja");
  expect(messagingControl("alta")).toBe("alta");
});
it("rejects a raw messaging credential or address as an account label", () => {
  const create = { provider: "telegram", mode: "shared" };
  for (const label of [
    "731000001:" + "Q".repeat(34),
    "Help 111111@s.whatsapp.net",
    "Desk\nspoof",
    "Desk +1 202 555 0199",
    "Desk 111111@lid",
  ]) {
    expect(MessagingAccountCreate.safeParse({ ...create, label }).success).toBe(false);
    expect(MessagingAccountEdit.safeParse({ expectedRevision: 2, label }).success).toBe(false);
  }
  expect(MessagingAccountCreate.safeParse({ ...create, label: "Reception 2" }).success).toBe(true);
});

// Phase 34 (D-01, D-02): the personal frames of the WhatsApp worker link.
const parseFrame = (frame: unknown) => MessagingFrameSchema.safeParse(frame).success;
const text = (more: Record<string, unknown> = {}) => ({
  op: "add",
  id: "3EB0C0FFEE",
  chat: "34600000000@s.whatsapp.net",
  fromMe: true,
  kind: "text",
  text: "Hola",
  at: 1_800_000_000_000,
  source: "live",
  ...more,
});
it("accepts personal and group chat ids but never status, newsletters or an empty id", () => {
  for (const jid of ["34600000000@s.whatsapp.net", "123@lid", "120363000000000000@g.us"])
    expect(PersonalJid.safeParse(jid).success).toBe(true);
  for (const jid of ["status@broadcast", "x@newsletter", ""])
    expect(PersonalJid.safeParse(jid).success).toBe(false);
  expect(MessagingJid.safeParse("120363000000000000@g.us").success).toBe(false);
  expect(MessagingJid.safeParse("34600000000@s.whatsapp.net").success).toBe(true);
});
it("starts an org or a personal session, and a pairing phone only for a personal one", () => {
  const start = { kind: "start", revision: 0, pairing: true };
  expect(parseFrame(start)).toBe(true);
  expect(parseFrame({ ...start, mode: "personal" })).toBe(true);
  expect(
    parseFrame({ ...start, mode: "personal", scope: { mode: "chosen", chats: ["123@lid"], since: 1 } }),
  ).toBe(true);
  expect(parseFrame({ ...start, mode: "personal", phone: "34600000000" })).toBe(true);
  expect(parseFrame({ ...start, phone: "34600000000" })).toBe(false);
  for (const phone of ["+34600000000", "123456", "1234567890123456", "34 600 000"])
    expect(parseFrame({ ...start, mode: "personal", phone })).toBe(false);
  expect(parseFrame({ ...start, mode: "personal", phone: "1234567" })).toBe(true);
  // ADR-0201: live holding until the first choice, and frames 3, only for a personal session.
  expect(parseFrame({ ...start, mode: "personal", frames: 3, holdLive: true })).toBe(true);
  expect(parseFrame({ ...start, holdLive: true })).toBe(false);
  expect(parseFrame({ ...start, frames: 3 })).toBe(false);
  expect(parseFrame({ ...start, mode: "personal", holdLive: false })).toBe(false);
});
it("asks the phone again only on a personal start, and only as `true` (ADR-0193)", () => {
  const start = { kind: "start", revision: 1, pairing: false };
  expect(parseFrame({ ...start, mode: "personal", phoneRetry: true })).toBe(true);
  expect(parseFrame({ ...start, phoneRetry: true })).toBe(false);
  expect(parseFrame({ ...start, mode: "personal", phoneRetry: false })).toBe(false);
  expect(parseFrame({ kind: "trace", counts: { phone_retry_sent: 2, phone_retry_answered: 1 } })).toBe(true);
  // Frames-3 words: an API that announced frames 2 never gets them.
  for (const w of ["phone_retry_sent", "phone_retry_answered"] as const)
    expect(PERSONAL_TRACE_V2).not.toContain(w);
});
it("bounds personal messages, chat lists, pairing codes and the scope", () => {
  expect(parseFrame({ kind: "personal", items: [text()] })).toBe(true);
  expect(parseFrame({ kind: "personal", items: Array.from({ length: 101 }, () => text()) })).toBe(false);
  expect(parseFrame({ kind: "personal", items: [text({ text: "x".repeat(4097) })] })).toBe(false);
  expect(parseFrame({ kind: "personal", items: [text({ text: "x".repeat(4096) })] })).toBe(true);
  const chat = { jid: "120363000000000000@g.us", group: true, name: "Equipo", lastAt: null };
  expect(parseFrame({ kind: "chats", items: [chat], more: true })).toBe(true);
  expect(parseFrame({ kind: "chats", items: Array.from({ length: 101 }, () => chat) })).toBe(false);
  expect(parseFrame({ kind: "chats", items: [{ ...chat, name: "n".repeat(101) }] })).toBe(false);
  expect(parseFrame({ kind: "code", value: "ABCD2345" })).toBe(true);
  for (const value of ["abcd2345", "ABCD-2345", "ABCD234"])
    expect(parseFrame({ kind: "code", value })).toBe(false);
  const chats = (n: number) => Array.from({ length: n }, (_, i) => `${1000 + i}@lid`);
  expect(parseFrame({ kind: "scope", scope: { mode: "chosen", chats: chats(500), since: 0 } })).toBe(true);
  expect(parseFrame({ kind: "scope", scope: { mode: "chosen", chats: chats(501), since: 0 } })).toBe(false);
  expect(parseFrame({ kind: "history_done", chats: 2, messages: 10 })).toBe(true);
  expect(parseFrame({ kind: "fetch_history", chat: "123@lid", count: 51 })).toBe(false);
  expect(PAIR_CODE_WINDOW_MS).toBe(170_000);
});
it("carries a group sender only for someone else's group message", () => {
  const base = { ...text(), chat: "120363000000000000@g.us", fromMe: false };
  expect(
    parseFrame({ kind: "personal", items: [{ ...base, participant: "34600000003@s.whatsapp.net" }] }),
  ).toBe(true);
  expect(parseFrame({ kind: "personal", items: [{ ...base, participant: "77@lid" }] })).toBe(true);
  expect(parseFrame({ kind: "personal", items: [{ ...base, participant: "120363000000000002@g.us" }] })).toBe(
    false,
  );
  expect(parseFrame({ kind: "personal", items: [{ ...base, fromMe: true, participant: "77@lid" }] })).toBe(
    false,
  );
  expect(parseFrame({ kind: "personal", items: [{ ...text(), participant: "77@lid" }] })).toBe(false);
});
it("pairs a group sender with its other id only as one phone id and one lid", () => {
  const base = { ...text(), chat: "120363000000000000@g.us", fromMe: false };
  const ok = (participant: string, participantAlias?: string) =>
    parseFrame({ kind: "personal", items: [{ ...base, participant, participantAlias }] });
  expect(ok("77@lid", "34600000003@s.whatsapp.net")).toBe(true);
  expect(ok("34600000003@s.whatsapp.net", "77@lid")).toBe(true);
  expect(ok("77@lid", "78@lid")).toBe(false);
  expect(parseFrame({ kind: "personal", items: [{ ...base, participantAlias: "77@lid" }] })).toBe(false);
});
