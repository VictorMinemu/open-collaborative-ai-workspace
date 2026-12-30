import type { MessagingFrame, PersonalScope, PersonalTrace } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { forApi, historyFrames, PersonalFilter, personalFrames } from "./personal";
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
      // ADR-0190: a voice note is kept by its kind alone.
      ["add", expect.any(String), "audio", "", false],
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

  it("counts why each decrypted message was not kept, by fixed words only (ADR-0190)", () => {
    const words: PersonalTrace[] = [];
    const note = (w: PersonalTrace) => void words.push(w);
    const f = new PersonalFilter(scope("chosen", [A]));
    const items = f.observe(
      live(
        personalRow(A, { text: "Mío", fromMe: true }),
        personalRow(B, { text: "Otro chat" }),
        personalRow(A, { text: "Viejo", at: Date.now() - 20 * DAY }),
        personalRow(A, { message: { reactionMessage: { text: "👍", key: { id: "X" } } } }),
        personalRow(A, { message: { audioMessage: { seconds: 4, url: "https://x" } } }),
        personalRow(A, { message: { stickerMessage: { url: "https://x" } } }),
        personalRow(A, {
          message: { locationMessage: { degreesLatitude: 1, degreesLongitude: 2, name: "Here" } },
        }),
      ),
      true,
      none,
      note,
    );
    // A voice note, a sticker and a location are kept by kind with no content at all.
    expect(items.map((i) => [i.kind, i.text, i.fromMe])).toEqual([
      ["text", "Mío", true],
      ["audio", "", false],
      ["sticker", "", false],
      ["other", "", false],
    ]);
    expect(words.sort()).toEqual(
      // B is not chosen (and this link's chats were chosen already: nothing held), and its other id is unknown.
      ["before_window", "out_of_scope", "kept", "kept", "kept", "kept", "no_text", "own", "unpaired"].sort(),
    );
    expect(JSON.stringify(items)).not.toMatch(/https|Here|👍/);
  });

  it("holds the history of chats not allowed yet in memory and lets it go when the member allows them (ADR-0190)", () => {
    const set = historySet([A, B, G], 30, { days: 10 });
    const f = new PersonalFilter(scope("chosen"));
    const words: PersonalTrace[] = [];
    const first = f.history(set, none, (w) => void words.push(w));
    expect(first?.items).toEqual([]);
    expect(words.filter((w) => w === "held")).toHaveLength(30);
    f.setScope(scope("chosen", [B]));
    const released = f.release();
    expect(released.length).toBe(10);
    expect(released.every((m) => m.chat === B && m.source === "history")).toBe(true);
    expect(released.map((m) => m.at)).toEqual([...released.map((m) => m.at)].sort((a, b) => b - a));
    // Released once; the others stay held until they are allowed, and a narrower window drops the old ones.
    expect(f.release()).toEqual([]);
    f.setScope(scope("all", [], Date.now() - 5 * DAY));
    const rest = f.release();
    expect(new Set(rest.map((m) => m.chat))).toEqual(new Set([A, G]));
    expect(rest.every((m) => m.at >= Date.now() - 5 * DAY)).toBe(true);
    expect(f.release()).toEqual([]);
  });

  // ADR-0201: neutral ids only, never a number.
  const L1 = "90031@lid",
    L2 = "90032@lid",
    LG = "900330@g.us";

  it("holds live messages until a never-chosen link's first choice: the chosen chats' leave, the rest are deleted", () => {
    // Linked, nothing chosen yet: L1 writes twice, the member writes once, one message is older than the window.
    const f = new PersonalFilter(scope("chosen"), {}, { holdLive: true });
    const words: PersonalTrace[] = [];
    const note = (w: PersonalTrace) => void words.push(w);
    const kept = f.observe(
      live(
        personalRow(L1, { id: "3EB0EARLY1", text: "Primero" }),
        personalRow(L1, { id: "3EB0EARLY2", text: "Segundo" }),
        personalRow(L1, { id: "3EB0MINE", text: "Mío", fromMe: true }),
        personalRow(L1, { id: "3EB0OLD", text: "Viejo", at: Date.now() - 20 * DAY }),
        personalRow(L2, { id: "3EB0OTHER", text: "Ajeno" }),
        personalRow(LG, { id: "3EB0GROUP", text: "Grupo", participant: "90034@lid" }),
      ),
      true,
      none,
      note,
    );
    expect(kept).toEqual([]);
    expect(words.filter((w) => w === "held_live")).toHaveLength(5);
    // The message older than the window is not held: its chat is not chosen yet, so it counts as out of scope.
    expect(words.filter((w) => w === "out_of_scope")).toHaveLength(1);
    expect(f.held).toBe(5);
    // The first choice (L1 only): L1's three leave as live messages, L2's and the group's are deleted, counted.
    f.setScope(scope("chosen", [L1]));
    const released = f.release();
    expect(released.map((m) => [m.chat, m.id, m.source])).toEqual(
      expect.arrayContaining([
        [L1, "3EB0EARLY1", "live"],
        [L1, "3EB0EARLY2", "live"],
        [L1, "3EB0MINE", "live"],
      ]),
    );
    expect(released).toHaveLength(3);
    expect(f.takeDiscarded()).toBe(2);
    expect(f.takeDiscarded()).toBe(0);
    expect(f.held).toBe(0);
    // Choosing L2 later brings nothing back: it was deleted at the first choice.
    f.setScope(scope("chosen", [L1, L2]));
    expect(f.release()).toEqual([]);
    // After the first choice a live message of a chat not allowed is dropped and counted, never held.
    words.length = 0;
    f.observe(
      live(personalRow(LG, { id: "3EB0LATE", text: "Tarde", participant: "90034@lid" })),
      true,
      none,
      note,
    );
    expect(words).toEqual(["out_of_scope"]);
    expect(f.held).toBe(0);
  });

  it("holds no live message on a link whose chats were chosen already, only history (ADR-0190)", () => {
    const f = new PersonalFilter(scope("chosen", [L1]));
    const words: PersonalTrace[] = [];
    f.observe(live(personalRow(L2, { text: "Fuera" })), true, none, (w) => void words.push(w));
    expect(words).toContain("out_of_scope");
    expect(words).not.toContain("held_live");
    expect(f.held).toBe(0);
  });

  it("a live message deleted before its chat is chosen is never released", () => {
    const f = new PersonalFilter(scope("chosen"), {}, { holdLive: true });
    f.observe(live(personalRow(L1, { id: "3EB0GONE", text: "Borrado" })), true, none);
    f.observe(
      live(personalRow(L1, { message: { protocolMessage: { type: 0, key: { id: "3EB0GONE" } } } })),
      true,
      none,
    );
    f.setScope(scope("chosen", [L1]));
    expect(JSON.stringify(f.release())).not.toContain("Borrado");
  });

  it("a delete or edit seen before its live message applies first: nothing for a delete, the edit for an edit", () => {
    const f = new PersonalFilter(scope("chosen"), {}, { holdLive: true });
    const words: PersonalTrace[] = [];
    const note = (w: PersonalTrace) => void words.push(w);
    // The phone delivers the delete and the edit before the messages they change.
    f.observe(
      live(
        personalRow(L1, { message: { protocolMessage: { type: 0, key: { id: "3EB0REVOKED" } } } }),
        personalRow(L1, {
          message: {
            protocolMessage: {
              type: 14,
              key: { id: "3EB0EDITED" },
              editedMessage: { conversation: "Corregido" },
            },
          },
        }),
      ),
      true,
      none,
      note,
    );
    f.observe(
      live(
        personalRow(L1, { id: "3EB0REVOKED", text: "Retirado" }),
        personalRow(L1, { id: "3EB0EDITED", text: "Original" }),
      ),
      true,
      none,
      note,
    );
    expect(words.filter((w) => w === "discarded_live")).toHaveLength(1);
    expect(words.filter((w) => w === "held_live")).toHaveLength(1);
    f.setScope(scope("chosen", [L1]));
    const released = f.release();
    expect(released.map((m) => [m.id, m.text])).toEqual([["3EB0EDITED", "Corregido"]]);
    expect(JSON.stringify(released)).not.toMatch(/Retirado|Original/);
  });

  it("wipe forgets every held message and remembered change: nothing is released after it", () => {
    const f = new PersonalFilter(scope("chosen"), {}, { holdLive: true });
    f.history(historySet([L1], 3, { days: 2 }), none);
    f.observe(live(personalRow(L1, { id: "3EB0LIVE", text: "Vivo" })), true, none);
    expect(f.held).toBe(4);
    f.wipe();
    expect(f.held).toBe(0);
    f.setScope(scope("chosen", [L1]));
    expect(f.release()).toEqual([]);
    expect(f.takeDiscarded()).toBe(0);
  });

  it("counts an out-of-scope direct message whose other id is unknown, and not one whose other id is known", () => {
    const lid = "90010@lid";
    const words: PersonalTrace[] = [];
    const note = (w: PersonalTrace) => void words.push(w);
    // The member chose A by its phone id; the message comes under its lid with no mapping known yet.
    const f = new PersonalFilter(scope("chosen", [A]));
    expect(f.observe(live(personalRow(lid, { text: "Hola" })), true, none, note)).toEqual([]);
    expect(words).toContain("unpaired");
    words.length = 0;
    // With the mapping known it is A's message and is kept.
    expect(f.observe(live(personalRow(lid, { text: "Hola" })), true, new Map([[lid, A]]), note)).toHaveLength(
      1,
    );
    expect(words).not.toContain("unpaired");
    // A group or scope `all` never counts it.
    words.length = 0;
    f.observe(live(personalRow(G, { text: "x", participant: lid })), true, none, note);
    expect(words).not.toContain("unpaired");
  });

  it("never releases a held message the sender deleted, and releases a held one as it was last edited (ADR-0190)", () => {
    const lid = "90002@lid",
      member = "34600000004@s.whatsapp.net",
      author = "90003@lid",
      authorPhone = "34600000005@s.whatsapp.net";
    const aliases = new Map([
      [lid, member],
      [member, lid],
      [author, authorPhone],
      [authorPhone, author],
    ]);
    const f = new PersonalFilter(scope("chosen"));
    const at = Date.now() - DAY;
    f.history(
      {
        ...historySet([], 0),
        messages: [
          personalRow(lid, { id: "3EB0GONE", text: "Borrado", at }),
          personalRow(G, { id: "3EB0EDIT", text: "Antes", at, participant: author }),
          personalRow(G, { id: "3EB0KEEP", text: "Otro autor", at, participant: "90004@lid" }),
        ],
      },
      aliases,
    );
    // The delete arrives under the chat's phone id, the edit under the author's phone id; an edit by someone else
    // with the same message id changes nothing.
    f.observe(
      live(
        personalRow(member, { message: { protocolMessage: { type: 0, key: { id: "3EB0GONE" } } } }),
        personalRow(G, {
          participant: authorPhone,
          message: {
            protocolMessage: {
              type: 14,
              key: { id: "3EB0EDIT" },
              editedMessage: { conversation: "Después" },
            },
          },
        }),
        personalRow(G, {
          participant: authorPhone,
          message: { protocolMessage: { type: 0, key: { id: "3EB0KEEP" } } },
        }),
      ),
      true,
      aliases,
    );
    f.setScope(scope("all"));
    expect(
      f
        .release()
        .map((m) => [m.id, m.text])
        .sort(),
    ).toEqual([
      ["3EB0EDIT", "Después"],
      ["3EB0KEEP", "Otro autor"],
    ]);
    expect(JSON.stringify(f.release())).not.toContain("Borrado");
  });

  it("does not hold history of a message deleted or edited before its history arrived (ADR-0190)", () => {
    const f = new PersonalFilter(scope("chosen"));
    const at = Date.now() - DAY;
    f.observe(
      live(
        personalRow(A, { message: { protocolMessage: { type: 0, key: { id: "3EB0LATE" } } } }),
        personalRow(B, {
          message: {
            protocolMessage: { type: 14, key: { id: "3EB0LEDIT" }, editedMessage: { conversation: "Nuevo" } },
          },
        }),
      ),
      true,
      none,
    );
    const words: PersonalTrace[] = [];
    f.history(
      {
        ...historySet([], 0),
        messages: [
          personalRow(A, { id: "3EB0LATE", text: "Borrado", at }),
          personalRow(B, { id: "3EB0LEDIT", text: "Viejo", at }),
        ],
      },
      none,
      (w) => void words.push(w),
    );
    expect(words).toEqual(["held"]);
    f.setScope(scope("all"));
    expect(f.release().map((m) => [m.chat, m.text])).toEqual([[B, "Nuevo"]]);
  });

  it("never stores a message deleted while its chat was not allowed, once the chat is allowed (ADR-0190)", () => {
    const f = new PersonalFilter(scope("chosen"));
    const at = Date.now() - DAY;
    f.observe(
      live(personalRow(A, { message: { protocolMessage: { type: 0, key: { id: "3EB0DEL" } } } })),
      true,
      none,
    );
    f.setScope(scope("chosen", [A]));
    const page = f.history(
      { ...historySet([], 0), messages: [personalRow(A, { id: "3EB0DEL", text: "Borrado", at })] },
      none,
    );
    expect(page?.items).toEqual([]);
    expect(f.release()).toEqual([]);
  });

  it("drops a held message whose edit would pass the memory cap, and remembers an oversized edit as a delete (ADR-0190)", () => {
    const f = new PersonalFilter(scope("chosen"), { heldChars: 20, lateChars: 10 });
    const at = Date.now() - DAY;
    f.history(
      { ...historySet([], 0), messages: [personalRow(A, { id: "3EB0BIG", text: "0123456789", at })] },
      none,
    );
    const edit = (chat: string, id: string, text: string) =>
      personalRow(chat, {
        message: { protocolMessage: { type: 14, key: { id }, editedMessage: { conversation: text } } },
      });
    f.observe(live(edit(A, "3EB0BIG", "x".repeat(30)), edit(B, "3EB0LONG", "y".repeat(11))), true, none);
    f.history(
      { ...historySet([], 0), messages: [personalRow(B, { id: "3EB0LONG", text: "Viejo", at })] },
      none,
    );
    f.setScope(scope("all"));
    expect(f.release()).toEqual([]);
  });

  it("keeps to what an API from before ADR-0190 reads, and sends a current API everything (ADR-0190)", () => {
    // One moment for every item: read twice, the clock can move between the two.
    const at = Date.now();
    const item = (kind: "text" | "audio" | "sticker" | "other") => ({
      op: "add" as const,
      chat: A,
      id: `3EB0${kind.toUpperCase()}`,
      fromMe: false,
      at,
      source: "live" as const,
      kind,
      text: kind === "text" ? "Hola" : "",
    });
    const personal: MessagingFrame = {
      kind: "personal",
      items: [item("text"), item("audio"), item("sticker")],
    };
    const anchors: MessagingFrame = {
      kind: "anchors",
      items: [{ chat: A, id: "3EB0A", fromMe: false, at: 1 }],
    };
    const trace: MessagingFrame = { kind: "trace", counts: { messages: 2, held: 1, undecrypted_phone: 1 } };
    expect(forApi(personal, undefined)).toEqual({ kind: "personal", items: [item("text")] });
    expect(forApi({ kind: "personal", items: [item("other")] }, undefined)).toBeUndefined();
    expect(forApi(anchors, undefined)).toBeUndefined();
    expect(forApi(trace, undefined)).toEqual({ kind: "trace", counts: { messages: 2 } });
    expect(forApi({ kind: "trace", counts: { held: 1 } }, undefined)).toBeUndefined();
    for (const f of [personal, anchors, trace]) expect(forApi(f, 2)).toBe(f);
    // An API that announced frames 2 never gets the frames-3 words; frames 3 gets them.
    const newer: MessagingFrame = {
      kind: "trace",
      counts: { messages: 1, held_live: 2, discarded_live: 1, unpaired: 1 },
    };
    expect(forApi(newer, 2)).toEqual({ kind: "trace", counts: { messages: 1 } });
    expect(forApi({ kind: "trace", counts: { held_live: 1 } }, 2)).toBeUndefined();
    expect(forApi(newer, 3)).toBe(newer);
    for (const f of [personal, anchors, trace]) expect(forApi(f, 3)).toBe(f);
    // ADR-0201: frames 4 also takes the recovered word; frames 3 and 2 never get it.
    const newest: MessagingFrame = {
      kind: "trace",
      counts: { undecrypted_direct: 2, held_live: 1, undecrypted_recovered: 1 },
    };
    expect(forApi(newest, 3)).toEqual({ kind: "trace", counts: { undecrypted_direct: 2, held_live: 1 } });
    expect(forApi(newest, 2)).toEqual({ kind: "trace", counts: { undecrypted_direct: 2 } });
    expect(forApi({ kind: "trace", counts: { undecrypted_recovered: 1 } }, 3)).toBeUndefined();
    expect(forApi(newest, 4)).toBe(newest);
    for (const f of [personal, anchors, trace, newer]) expect(forApi(f, 4)).toBe(f);
  });

  it("reports each chat's newest message once it moves, without any text (ADR-0190)", () => {
    const f = new PersonalFilter(scope("none"));
    f.history(historySet([A, G], 6, { days: 2 }), none);
    const anchors = f.takeAnchors();
    expect(anchors.map((a) => a.chat).sort()).toEqual([A, G].sort());
    expect(anchors.every((a) => Object.keys(a).sort().join() === "at,chat,fromMe,id")).toBe(true);
    expect(f.takeAnchors()).toEqual([]);
    f.observe(live(personalRow(A, { text: "Nuevo", id: "3EB0NEW" })), true, none);
    expect(f.takeAnchors()).toMatchObject([{ chat: A, id: "3EB0NEW" }]);
    // An older message does not move it.
    f.observe(live(personalRow(A, { text: "Antes", at: Date.now() - DAY })), true, none);
    expect(f.takeAnchors()).toEqual([]);
  });
});
