import { describe, expect, it } from "vitest";
import { ASSISTANT_IMPORT_CAPS, importParsesInFlight, type ParsedExport, parseExport } from "./parse";
import {
  type ChatgptConversationSpec,
  chatgptConversation,
  chatgptConversationsJson,
  chatgptExportEntries,
  chatgptExportZip,
  zipOf,
} from "./zip-fixtures.test-util";

/**
 * 07.26 (AGS4-02, D-14, D-15, D-59): an export from another assistant is read only in the bounded child and comes
 * back as plain items or one refusal code. Every case here runs the real child; the uploaded file's name never
 * reaches `parseExport` (it takes bytes only).
 */

const DAY = 86_400;
/** 2026-01-01T12:00:00Z in epoch seconds. */
const BASE = 1_767_268_800;

function isoDay(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

/** Ana's conversation `i`: two of her messages, two replies, one edited-away message and one hidden message. */
function anaSpec(i: number, extra: Partial<ChatgptConversationSpec> = {}): ChatgptConversationSpec {
  return {
    title: `Trip plan ${i}`,
    updateTime: BASE + i * DAY,
    userTexts: [`Ana asks about leg ${i}`, `Ana follows up on leg ${i}`],
    assistantTexts: [`Assistant answers leg ${i}`, `Assistant adds detail ${i}`],
    offBranchText: `Ana edited this away ${i}`,
    hiddenText: `Hidden context ${i}`,
    ...extra,
  };
}

/** 35 conversations, file order shuffled; the most recent (34) carries the current instructions, 10 older ones. */
function anaConversations(
  instructions: ChatgptConversationSpec["instructions"] | null = {
    form: "metadata",
    aboutUser: "I lead the logistics team in Valencia.",
    aboutModel: "Answer briefly, in Spanish, with numbered steps.",
  },
): Record<string, unknown>[] {
  const order = Array.from({ length: 35 }, (_, i) => (i * 13) % 35);
  return order.map((i) => {
    if (instructions && i === 34) return chatgptConversation(anaSpec(i, { instructions }));
    if (instructions && i === 10) {
      return chatgptConversation(
        anaSpec(i, {
          instructions: { form: "metadata", aboutUser: "Old profile", aboutModel: "Old instructions" },
        }),
      );
    }
    return chatgptConversation(anaSpec(i));
  });
}

function expectedConversations(): { kind: string; title: string; text: string; date: string }[] {
  return Array.from({ length: 30 }, (_, k) => {
    const i = 34 - k;
    return {
      kind: "conversation",
      title: `Trip plan ${i}`,
      text: `Ana asks about leg ${i}\n\nAna follows up on leg ${i}`,
      date: isoDay(BASE + i * DAY),
    };
  });
}

async function parsed(bytes: Uint8Array): Promise<Extract<ParsedExport, { ok: true }>> {
  const out = await parseExport(bytes);
  if (!out.ok) throw new Error(`expected items, got ${out.code}`);
  expect(importParsesInFlight()).toBe(0);
  return out;
}

const enc = (s: string) => new TextEncoder().encode(s);

describe("parseExport: ChatGPT exports (D-14, D-59)", () => {
  it("a ChatGPT ZIP with custom instructions and 35 conversations yields the instructions and the 30 most recent conversations with only the person's text messages along current_node → parent", async () => {
    const pids: number[] = [];
    const out = await parseExport(chatgptExportZip({ conversations: anaConversations() }), undefined, {
      onSpawn: (pid) => pids.push(pid),
    });
    expect(pids).toHaveLength(1);
    expect(out).toEqual({
      ok: true,
      source: "chatgpt",
      services: [],
      items: [
        {
          kind: "instructions",
          title: "How I want you to answer",
          text: "Answer briefly, in Spanish, with numbered steps.",
          date: null,
        },
        { kind: "about", title: "About me", text: "I lead the logistics team in Valencia.", date: null },
        ...expectedConversations(),
      ],
    });
    const all = JSON.stringify(out);
    for (const absent of ["Assistant answers", "edited this away", "Hidden context", "Old instructions"]) {
      expect(all).not.toContain(absent);
    }
    for (let i = 0; i < 5; i++) expect(all).not.toContain(`"Trip plan ${i}"`);
    expect(importParsesInFlight()).toBe(0);
  });

  it("the user_editable_context form is read the same; OpenAI's preamble and fence keep only the person's words", async () => {
    const preamble =
      "The user provided the following information about themselves. This user profile is shown to you in all conversations they have -- this means it is not relevant to 99% of requests.\nUser profile:\n```";
    const out = await parsed(
      chatgptExportZip({
        conversations: anaConversations({
          form: "editable",
          userProfile: `${preamble}I lead the logistics team in Valencia.\n\`\`\``,
          userInstructions:
            "The user provided the additional info about how they would like you to respond:\n```Answer briefly, in Spanish, with numbered steps.```",
        }),
      }),
    );
    expect(out.items.slice(0, 2)).toEqual([
      {
        kind: "instructions",
        title: "How I want you to answer",
        text: "Answer briefly, in Spanish, with numbered steps.",
        date: null,
      },
      { kind: "about", title: "About me", text: "I lead the logistics team in Valencia.", date: null },
    ]);
    expect(out.items.slice(2)).toEqual(expectedConversations());
  });

  it("missing custom-instruction keys are normal (D-59): only conversation items", async () => {
    const out = await parsed(chatgptExportZip({ conversations: anaConversations(null) }));
    expect(out.source).toBe("chatgpt");
    expect(out.items).toEqual(expectedConversations());
  });

  it("only the key present gives its item: an about-me alone", async () => {
    const out = await parsed(
      chatgptExportZip({
        conversations: [
          chatgptConversation(anaSpec(1, { instructions: { form: "metadata", aboutUser: "Ana" } })),
        ],
      }),
    );
    expect(out.items.map((i) => i.kind)).toEqual(["about", "conversation"]);
  });

  it("a bare conversations.json and sharded conversations-000.json/-001.json parse to the same items", async () => {
    const conversations = anaConversations();
    const single = await parsed(chatgptExportZip({ conversations }));
    const bare = await parsed(enc(`﻿ \n\t${chatgptConversationsJson(conversations)}\n`));
    const sharded = await parsed(chatgptExportZip({ conversations, shards: 2 }));
    const stored = await parsed(chatgptExportZip({ conversations, deflate: false }));
    expect(bare).toEqual(single);
    expect(sharded).toEqual(single);
    expect(stored).toEqual(single);
  });
});

describe("parseExport: detection by entry names, never by the file's name (D-14)", () => {
  it("a ChatGPT export uploaded as claude.zip is chatgpt (there is no name parameter)", async () => {
    expect(parseExport.length).toBeLessThanOrEqual(1);
    const out = await parsed(chatgptExportZip({ conversations: [chatgptConversation(anaSpec(3))] }));
    expect(out.source).toBe("chatgpt");
  });

  it("a ZIP holding only notes.txt is unknown_archive", async () => {
    expect(await parseExport(zipOf([{ name: "notes.txt", data: "fictional notes" }]))).toEqual({
      ok: false,
      code: "unknown_archive",
    });
    expect(importParsesInFlight()).toBe(0);
  });

  it("one shared top folder is stripped and __MACOSX/ entries are ignored", async () => {
    const out = await parsed(
      zipOf(
        chatgptExportEntries({
          conversations: [chatgptConversation(anaSpec(3))],
          topFolder: "export",
          extraEntries: [{ name: "__MACOSX/export/._conversations.json", data: "resource fork" }],
        }),
      ),
    );
    expect(out.source).toBe("chatgpt");
    expect(out.items).toHaveLength(1);
  });

  it("a ZIP of conversation files only is decided by the first element's shape", async () => {
    const out = await parsed(
      zipOf([
        { name: "conversations.json", data: chatgptConversationsJson([chatgptConversation(anaSpec(2))]) },
      ]),
    );
    expect(out.source).toBe("chatgpt");
    const claude = zipOf([
      { name: "conversations.json", data: JSON.stringify([{ uuid: "c1", name: "x", chat_messages: [] }]) },
    ]);
    expect(await parseExport(claude)).toEqual({ ok: false, code: "nothing_found" });
    const other = zipOf([{ name: "conversations.json", data: JSON.stringify([{ something: "else" }]) }]);
    expect(await parseExport(other)).toEqual({ ok: false, code: "unknown_archive" });
  });

  it("Claude and IDEM archives are recognized and answer nothing_found until plan 25", async () => {
    const claude = zipOf([
      { name: "conversations.json", data: "[]" },
      { name: "users.json", data: "[]" },
      { name: "projects.json", data: "[]" },
    ]);
    expect(await parseExport(claude)).toEqual({ ok: false, code: "nothing_found" });
    const idem = zipOf([
      { name: "idem-export/memory.md", data: "# Memory" },
      { name: "idem-export/topics/a.md", data: "# A" },
    ]);
    expect(await parseExport(idem)).toEqual({ ok: false, code: "nothing_found" });
    const silent = chatgptExportZip({
      conversations: [chatgptConversation({ title: "Only replies", updateTime: BASE, userTexts: [] })],
    });
    expect(await parseExport(silent)).toEqual({ ok: false, code: "nothing_found" });
    expect(importParsesInFlight()).toBe(0);
  });
});

describe("parseExport: imported text is plain data (D-15, Pitfall 4)", () => {
  it("titles become one clean line of at most 200 characters; text is well-formed and cut on a character boundary", async () => {
    const longTitle = `Plan\u0000\n\n\n  ${"x".repeat(300)}`;
    const out = await parsed(
      chatgptExportZip({
        conversations: [
          chatgptConversation({
            title: longTitle,
            updateTime: BASE + 3 * DAY,
            userTexts: ["broken \ud800 surrogate", "a\u0000b\r\nc\u0007d"],
          }),
          chatgptConversation({ title: "   ", updateTime: BASE + 2 * DAY, userTexts: ["€".repeat(20_000)] }),
        ],
      }),
    );
    const [first, second] = out.items;
    expect(first?.title).toBe(`Plan ${"x".repeat(195)}`);
    expect(first?.title).toHaveLength(200);
    expect(first?.text).toBe("broken � surrogate\n\nab\ncd");
    expect(first?.text.isWellFormed()).toBe(true);
    expect(second?.title).toBe("Untitled conversation");
    // 32 KiB of a three-byte character: 10,922 whole characters (32,766 bytes), never a broken one.
    expect(second?.text).toBe("€".repeat(10_922));
    expect(Buffer.byteLength(second?.text ?? "")).toBeLessThanOrEqual(
      ASSISTANT_IMPORT_CAPS.conversationTextBytes,
    );
  });

  it("dates are the UTC day of update_time, null when it is not a plausible timestamp", async () => {
    const out = await parsed(
      chatgptExportZip({
        conversations: [
          { ...chatgptConversation(anaSpec(1)), update_time: 1e12, create_time: null },
          chatgptConversation({ ...anaSpec(0), updateTime: 1_767_311_999.5 }),
        ],
      }),
    );
    // The far-future one still sorts first (its timestamp is finite), but has no date.
    expect(out.items.map((i) => i.date)).toEqual([null, "2026-01-01"]);
  });
});

describe("parseExport: the size bound before any child", () => {
  it("bytes over caps.inputBytes are too_large without a child", async () => {
    const pids: number[] = [];
    const out = await parseExport(
      new Uint8Array(17),
      { ...ASSISTANT_IMPORT_CAPS, inputBytes: 16 },
      { onSpawn: (pid) => pids.push(pid) },
    );
    expect(out).toEqual({ ok: false, code: "too_large" });
    expect(pids).toEqual([]);
    expect(importParsesInFlight()).toBe(0);
  });
});
