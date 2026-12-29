import type { MessagingFrame, PersonalScope } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { historyFrames, PersonalFilter, personalFrames } from "./personal";
import { historySet, personalRow } from "./testing";

const DAY = 86_400_000;
const A = "34600000001@s.whatsapp.net",
  B = "34600000002@s.whatsapp.net",
  G = "120363000000000001@g.us";
function scope(mode: PersonalScope["mode"], chats: string[] = [], since = Date.now() - 14 * DAY) {
  return { mode, chats, since };
}
const none = new Map<string, string>();
function live(...messages: unknown[]) {
  return { type: "notify", messages };
}

describe("personal filter", () => {
  it("scope all forwards one-to-one and group texts in the window and drops old, status and newsletters", () => {
    const f = new PersonalFilter(scope("all"));
    const items = f.observe(
      live(
        personalRow(A, { text: "Hola" }),
        personalRow(G, { text: "Grupo", participant: "34600000009@s.whatsapp.net" }),
        personalRow(B, { text: "Viejo", at: Date.now() - 20 * DAY }),
        personalRow("status@broadcast", { text: "Estado" }),
        personalRow("120363000000000002@newsletter", { text: "Canal" }),
      ),
      true,
      none,
    );
    expect(items.map((i) => [i.chat, i.text, i.op, i.source])).toEqual([
      [A, "Hola", "add", "live"],
      [G, "Grupo", "add", "live"],
    ]);
    expect(items[1]?.participant).toBe("34600000009@s.whatsapp.net");
  });

  it("scope chosen keeps the member's own and others' messages of chosen chats only; none forwards nothing", () => {
    const f = new PersonalFilter(scope("chosen", [A]));
    const items = f.observe(
      live(
        personalRow(A, { text: "Mío", fromMe: true }),
        personalRow(A, { text: "Suyo" }),
        personalRow(B, { text: "Otro chat" }),
      ),
      true,
      none,
    );
    expect(items.map((i) => [i.chat, i.fromMe])).toEqual([
      [A, true],
      [A, false],
    ]);
    f.setScope(scope("none"));
    expect(f.observe(live(personalRow(A, { text: "Nada" })), true, none)).toEqual([]);
  });

  it("maps edits and deletes of allowed chats from the event envelope and media to captions without bytes", () => {
    const f = new PersonalFilter(scope("chosen", [G, A]));
    const sender = "90001@lid",
      phone = "34600000003@s.whatsapp.net";
    const aliases = new Map([
      [sender, phone],
      [phone, sender],
    ]);
    const items = f.observe(
      live(
        // The target key claims fromMe and another author: only the envelope counts.
        personalRow(G, {
          participant: phone,
          message: {
            protocolMessage: {
              type: 14,
              key: { id: "TARGET1", fromMe: true, participant: "34699999999@s.whatsapp.net" },
              editedMessage: { conversation: "Corregido" },
            },
          },
        }),
        personalRow(G, {
          participant: sender,
          message: { protocolMessage: { type: 0, key: { id: "TARGET2", fromMe: true } } },
        }),
        personalRow(A, { message: { imageMessage: { caption: "Foto", url: "https://x", mediaKey: "k" } } }),
        personalRow(A, { message: { videoMessage: {} } }),
        personalRow(A, {
          message: { documentWithCaptionMessage: { message: { documentMessage: { caption: "Doc" } } } },
        }),
        personalRow(A, { message: { audioMessage: {} } }),
      ),
      true,
      aliases,
    );
    expect(items.map((i) => [i.op, i.id, i.kind, i.text, i.fromMe])).toEqual([
      ["edit", "TARGET1", "text", "Corregido", false],
      ["revoke", "TARGET2", "text", "", false],
      ["add", expect.any(String), "photo", "Foto", false],
      ["add", expect.any(String), "video", "", false],
      ["add", expect.any(String), "file", "Doc", false],
    ]);
    // The canonical lid is the participant and the phone id its alias, both from the envelope.
    expect(items.slice(0, 2).map((i) => [i.participant, i.participantAlias])).toEqual([
      [sender, phone],
      [sender, phone],
    ]);
    expect(JSON.stringify(items)).not.toContain("https://x");
  });

  it("a history set under chosen-with-nothing gives names only; under all, names and recent messages", () => {
    const set = historySet([A, B, G], 40, { days: 30 });
    const chosen = new PersonalFilter(scope("chosen"));
    const quiet = chosen.history(set, none);
    if (!quiet) throw Error("No result");
    const frames = historyFrames(quiet);
    expect(frames.map((f) => f.kind)).toEqual(["chats", "history_done"]);
    const chats = frames[0] as Extract<MessagingFrame, { kind: "chats" }>;
    expect(chats.items.map((c) => [c.jid, c.group, c.name])).toEqual([
      [A, false, "Chat 0"],
      [B, false, "Chat 1"],
      [G, true, "Chat 2"],
    ]);
    expect(JSON.stringify(frames)).not.toContain("History text");
    // Anchors: the newest key and timestamp per chat, in memory only.
    for (const chat of [A, B, G]) expect(chosen.anchors.get(chat)?.remoteJid).toBe(chat);
    const newestA = Math.max(
      ...set.messages.filter((m) => m.key.remoteJid === A).map((m) => m.messageTimestamp * 1000),
    );
    expect(chosen.anchors.get(A)?.at).toBe(newestA);

    const all = new PersonalFilter(scope("all"));
    const open = all.history(set, none);
    if (!open) throw Error("No result");
    const kinds = historyFrames(open).map((f) => f.kind);
    expect(kinds[0]).toBe("chats");
    expect(kinds).toContain("personal");
    const since = Date.now() - 14 * DAY;
    expect(open.items.length).toBeGreaterThan(0);
    expect(open.items.length).toBeLessThan(40);
    expect(open.items.every((m) => m.at >= since && m.source === "history")).toBe(true);
    const done = historyFrames(open).at(-1);
    expect(done).toEqual({ kind: "history_done", chats: 3, messages: open.items.length });
  });

  it("says where each chat name came from: the member's contacts, a group subject, or the sender's own push name", () => {
    // History: the conversation's own name is the member's contact name (a group's is its subject). A name found only
    // in the contacts list as a push name or a username was chosen by the other person.
    const set = {
      ...historySet([A, B, G], 0),
      chats: [
        { id: A, name: "Laura (work)" },
        { id: B, displayName: "Laura" },
        { id: G, name: "Equipo" },
        { id: "34600000004@s.whatsapp.net" },
        { id: "34600000005@s.whatsapp.net" },
      ],
      contacts: [
        { id: "34600000004@s.whatsapp.net", notify: "Laura" },
        { id: "34600000005@s.whatsapp.net", name: "lauri", username: "lauri" },
      ],
    };
    const r = new PersonalFilter(scope("chosen")).history(set, none);
    expect(r?.chats.map((c) => [c.name, c.nameSource])).toEqual([
      ["Laura (work)", "contact"],
      ["Laura", "push"],
      ["Equipo", "subject"],
      ["Laura", "push"],
      ["lauri", "push"],
    ]);
    // Live: a chat first seen in live traffic is announced by the sender's push name, marked as theirs.
    const f = new PersonalFilter(scope("all"));
    f.observe(live(personalRow(A, { pushName: "Laura" })), true, none);
    f.observe(
      live(personalRow(G, { participant: "34600000009@s.whatsapp.net", pushName: "Mallory" })),
      true,
      none,
    );
    expect(f.takeFresh().map((c) => [c.jid, c.name, c.nameSource])).toEqual([
      [A, "Laura", "push"],
      [G, null, null],
    ]);
  });

  it("a scope frame replacing [A] with [B] stops A and forwards B", () => {
    const f = new PersonalFilter(scope("chosen", [A]));
    expect(f.observe(live(personalRow(A, { text: "1" })), true, none)).toHaveLength(1);
    f.setScope(scope("chosen", [B]));
    const items = f.observe(live(personalRow(A, { text: "2" }), personalRow(B, { text: "3" })), true, none);
    expect(items.map((i) => i.chat)).toEqual([B]);
  });

  it("batches at most 100 items per frame and marks every non-final fragment", () => {
    const f = new PersonalFilter(scope("all"));
    const rows = Array.from({ length: 205 }, (_, i) => personalRow(A, { text: `m${i}` }));
    const frames = personalFrames(f.observe(live(...rows), true, none));
    expect(frames.map((x) => [x.items.length, "more" in x && x.more])).toEqual([
      [100, true],
      [100, true],
      [5, false],
    ]);
  });
});
