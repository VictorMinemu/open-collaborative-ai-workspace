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

// ---------------------------------------------------------------------------------------------------------------
// Claude and IDEM (D-14, D-59). Every fixture below is synthetic text written for these tests, never a real export.
// ---------------------------------------------------------------------------------------------------------------

const iso = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString();

/** Claude conversation `i`: Ana's text blocks, an assistant reply, non-text blocks and the older `text`-only form. */
function claudeConversation(i: number): Record<string, unknown> {
  const at = iso(BASE + i * DAY);
  const textBlock = (text: string) => ({ type: "text", text });
  return {
    uuid: `conversation-${i}`,
    name: `Recipe chat ${i}`,
    created_at: iso(BASE + i * DAY - 3_600),
    updated_at: at,
    account: { uuid: "account-fictional" },
    chat_messages: [
      {
        uuid: `h1-${i}`,
        sender: "human",
        text: `Ana asks Claude about dish ${i}`,
        content: [textBlock(`Ana asks Claude about dish ${i}`)],
        created_at: at,
      },
      {
        uuid: `a1-${i}`,
        sender: "assistant",
        text: `Claude answers dish ${i}`,
        content: [textBlock(`Claude answers dish ${i}`)],
        created_at: at,
      },
      {
        uuid: `h2-${i}`,
        sender: "human",
        text: `Flattened copy ${i}`,
        content: [
          textBlock(`Ana adds a detail about dish ${i}`),
          { type: "image", file_name: `photo-${i}.jpg` },
          { type: "tool_result", content: [textBlock(`Tool output ${i}`)] },
        ],
        created_at: at,
      },
      {
        uuid: `h3-${i}`,
        sender: "human",
        text: `Image only ${i}`,
        content: [{ type: "image", file_name: `only-image-${i}.jpg` }],
        created_at: at,
      },
      { uuid: `h4-${i}`, sender: "human", text: `Older export form ${i}`, created_at: at },
    ],
  };
}

const claudeProjectsJson = JSON.stringify([
  {
    uuid: "project-kitchen",
    name: "Kitchen renovation",
    description: "Planning the new kitchen.",
    is_private: true,
    prompt_template: "Answer as a careful contractor would.",
    created_at: iso(BASE),
    updated_at: iso(BASE + DAY),
    docs: [
      {
        uuid: "doc-1",
        filename: "budget.md",
        content: "The budget document is a long sentence that must never leave the reader process.",
        created_at: iso(BASE),
      },
      {
        uuid: "doc-2",
        filename: "floor plan.txt",
        content: "The floor plan document is another long sentence that stays out of every item.",
        created_at: iso(BASE),
      },
    ],
  },
  {
    uuid: "project-garden",
    name: "Garden",
    description: "Spring planting for the back garden.",
    prompt_template: "",
    docs: [],
  },
  {
    uuid: "project-starter",
    name: "How to use Claude",
    description: "An example project.",
    is_starter_project: true,
    docs: [],
  },
]);

const claudeMemoriesJson = JSON.stringify([
  {
    conversations_memory: "Ana cooks on weekends and prefers metric units.",
    project_memories: {
      "project-kitchen": "The kitchen budget is tight this year.",
      "project-gone": "An older project about the balcony.",
    },
  },
]);

/** A Claude data export: `users.json`, `projects.json`, `conversations.json` (35, shuffled) and `memories.json`. */
function claudeExportZip(opts: { memories?: boolean } = {}): Uint8Array {
  const order = Array.from({ length: 35 }, (_, i) => (i * 13) % 35);
  return zipOf([
    {
      name: "users.json",
      data: JSON.stringify([{ uuid: "user-fictional", full_name: "Ana Fictional" }]),
      deflate: true,
    },
    { name: "projects.json", data: claudeProjectsJson, deflate: true },
    { name: "conversations.json", data: JSON.stringify(order.map(claudeConversation)), deflate: true },
    ...(opts.memories === false ? [] : [{ name: "memories.json", data: claudeMemoriesJson, deflate: true }]),
  ]);
}

const claudeMemoryItems = [
  { kind: "memory", title: "Memory", text: "Ana cooks on weekends and prefers metric units.", date: null },
  {
    kind: "topic",
    title: "Project memory: Kitchen renovation",
    text: "The kitchen budget is tight this year.",
    date: null,
  },
  { kind: "topic", title: "Project memory 01", text: "An older project about the balcony.", date: null },
];

const claudeProjectItems = [
  {
    kind: "project",
    title: "Kitchen renovation",
    text: "Planning the new kitchen.\n\nInstructions:\nAnswer as a careful contractor would.\n\nDocuments: budget.md, floor plan.txt",
    date: null,
  },
  { kind: "project", title: "Garden", text: "Spring planting for the back garden.", date: null },
];

function claudeConversationItems(): { kind: string; title: string; text: string; date: string }[] {
  return Array.from({ length: 30 }, (_, k) => {
    const i = 34 - k;
    return {
      kind: "conversation",
      title: `Recipe chat ${i}`,
      text: `Ana asks Claude about dish ${i}\n\nAna adds a detail about dish ${i}\n\nOlder export form ${i}`,
      date: isoDay(BASE + i * DAY),
    };
  });
}

describe("parseExport: Claude exports (D-14, D-59)", () => {
  it("a Claude ZIP yields memories (conversations_memory, project_memories) when present, projects (name, description, prompt_template; docs by name only) and the 30 most recent conversations with only sender human text blocks", async () => {
    const out = await parsed(claudeExportZip());
    expect(out).toEqual({
      ok: true,
      source: "claude",
      services: [],
      items: [...claudeMemoryItems, ...claudeProjectItems, ...claudeConversationItems()],
    });
    const all = JSON.stringify(out);
    for (const absent of [
      "Claude answers",
      "Tool output",
      "Flattened copy",
      "Image only",
      "photo-",
      "only-image",
      "must never leave",
      "stays out of every item",
      "How to use Claude",
      "Ana Fictional",
    ]) {
      expect(all).not.toContain(absent);
    }
    for (let i = 0; i < 5; i++) expect(all).not.toContain(`"Recipe chat ${i}"`);
  });

  it("missing memories.json is normal: no memory or project-memory items, the rest unchanged", async () => {
    const out = await parsed(claudeExportZip({ memories: false }));
    expect(out).toEqual({
      ok: true,
      source: "claude",
      services: [],
      items: [...claudeProjectItems, ...claudeConversationItems()],
    });
  });

  it("shapes that do not match skip that piece, never the archive (D-59)", async () => {
    const out = await parsed(
      zipOf([
        { name: "users.json", data: "[]" },
        { name: "projects.json", data: JSON.stringify({ not: "an array" }) },
        {
          name: "memories.json",
          data: JSON.stringify([{ conversations_memory: 42, project_memories: "x" }]),
        },
        {
          name: "conversations.json",
          data: JSON.stringify([
            "not an object",
            { uuid: "c-x", name: "No messages" },
            claudeConversation(3),
            { name: "Odd messages", chat_messages: [null, 7, { sender: "human", content: "not blocks" }] },
          ]),
        },
      ]),
    );
    expect(out.source).toBe("claude");
    expect(out.items.map((i) => i.title)).toEqual(["Recipe chat 3"]);
  });

  it("a bare Claude conversations.json is claude, read the same way", async () => {
    const out = await parsed(enc(JSON.stringify([claudeConversation(2), claudeConversation(1)])));
    expect(out.source).toBe("claude");
    expect(out.items.map((i) => i.title)).toEqual(["Recipe chat 2", "Recipe chat 1"]);
    expect(out.items[0]?.text).toBe(
      "Ana asks Claude about dish 2\n\nAna adds a detail about dish 2\n\nOlder export form 2",
    );
  });
});

/** An IDEM export: every entry under one top folder (synthetic Markdown written for these tests). */
function idemZip(files: Readonly<Record<string, string>>, deflate = true): Uint8Array {
  return zipOf(Object.entries(files).map(([name, data]) => ({ name: `idem-export/${name}`, data, deflate })));
}

const IDEM_FILES: Readonly<Record<string, string>> = {
  "memory.md": "# What I know about Ana\n\nAna runs a bakery in Valencia.\n",
  "topics/work/clients.md": "---\nname: Clients\n---\nThe bakery supplies three cafés.\n",
  "topics/recipes.md": "Sourdough ratio 1:5.\n",
  "skills/notes/SKILL.md":
    "---\nname: notes\ndescription: Take tidy notes\n---\n# Notes\n\nWrite notes as bullet lists.\n",
  "jobs/morning.md":
    '---\nschedule: ["0 8 * * 1-5"]\ndescription: Morning brief\nauto-approve: [ocw_http_request, ocw_memory_write]\n---\nSummarize the overnight orders.\n',
  "jobs/once.md":
    "---\ndescription: Inventory reminder\nfireAt: 2026-12-01T09:00:00Z\nuntil: '2026-12-31'\n---\nRemind me to count the flour.\n",
  "jobs/weekly.md":
    '---\nname: Weekly totals\nschedule:\n  - every monday morning\n  - "30 7 * * 1"\nuntil: 2027-06-30\n---\nAdd up the week\'s sales.\n',
  "loops/active/inbox.md": "# Inbox loop\n\nCheck the order inbox and sort it.\n",
  "missions/q1/plan.md": "# Q1 plan\n\nOpen a second shop.\n",
  "idem/mcp/holded.md": "# Holded\n\nAccounting.\n",
  "idem/mcp/Gmail.md": "# Gmail\n",
};

const IDEM_ITEMS = [
  {
    kind: "memory",
    title: "What I know about Ana",
    text: "# What I know about Ana\n\nAna runs a bakery in Valencia.",
    date: null,
  },
  { kind: "topic", title: "recipes", text: "Sourdough ratio 1:5.", date: null },
  { kind: "topic", title: "Clients", text: "The bakery supplies three cafés.", date: null },
  { kind: "skill", title: "Notes", text: "# Notes\n\nWrite notes as bullet lists.", date: null },
  {
    kind: "routine",
    title: "Morning brief",
    text: "Summarize the overnight orders.",
    date: null,
    routine: { cron: "0 8 * * 1-5", instructions: "Summarize the overnight orders." },
  },
  {
    kind: "routine",
    title: "Inventory reminder",
    text: "Remind me to count the flour.",
    date: null,
    routine: {
      scheduleText: "Fires at 2026-12-01T09:00:00Z; until 2026-12-31",
      instructions: "Remind me to count the flour.",
    },
  },
  {
    kind: "routine",
    title: "Weekly totals",
    text: "Add up the week's sales.",
    date: null,
    routine: {
      cron: "30 7 * * 1",
      scheduleText: "Until 2027-06-30",
      instructions: "Add up the week's sales.",
    },
  },
  {
    kind: "routine",
    title: "Inbox loop",
    text: "# Inbox loop\n\nCheck the order inbox and sort it.",
    date: null,
    routine: { instructions: "# Inbox loop\n\nCheck the order inbox and sort it." },
  },
  { kind: "project", title: "Q1 plan", text: "# Q1 plan\n\nOpen a second shop.", date: null },
];

describe("parseExport: IDEM exports (D-14, D-59)", () => {
  it("an IDEM ZIP yields memory.md, topics, user skills, jobs with schedule / description / fireAt / until, active loops, missions and idem/mcp service names", async () => {
    const out = await parsed(idemZip(IDEM_FILES));
    expect(out).toEqual({ ok: true, source: "idem", services: ["gmail", "holded"], items: IDEM_ITEMS });
    const all = JSON.stringify(out);
    expect(all).not.toContain("auto-approve");
    expect(all).not.toContain("ocw_http_request");
    expect(all).not.toContain("ocw_memory_write");
    expect(all).not.toContain("Accounting");
  });

  it("idem/system, dreams, archived and failed jobs, nested archives and binaries are skipped", async () => {
    const out = await parsed(
      idemZip({
        ...IDEM_FILES,
        "idem/system/skills/x/SKILL.md": "# System skill\n\nIDEM's own skill.\n",
        "idem/system/jobs/y.md": '---\nschedule: ["0 * * * *"]\n---\nIDEM system job.\n',
        "dreams/2026-11.md": "# Dream\n\nA dream journal entry.\n",
        "jobs/archived/old.md": "# Old job\n\nArchived.\n",
        "jobs/errors/bad.md": "# Bad job\n\nFailed.\n",
        "topics/pic.png": "\u0089PNG\r\n\u001a\nbinary",
        "topics/old.zip": "PK\u0003\u0004nested",
        "topics/._clients.md": "\u0000\u0005\u0016\u0007 AppleDouble",
        "topics/binary.md": "text\u0000with a NUL byte",
        "jobs/nested/deeper.md": "# Deeper\n\nOne level only.\n",
      }),
    );
    expect(out).toEqual({ ok: true, source: "idem", services: ["gmail", "holded"], items: IDEM_ITEMS });
  });

  it("finds the folder with memory.md below the top, beside other folders, and reads nothing outside it", async () => {
    const nested = (extra: Readonly<Record<string, string>>) =>
      zipOf(
        Object.entries({
          ...Object.fromEntries(Object.entries(IDEM_FILES).map(([k, v]) => [`notes/${k}`, v])),
          ...extra,
        }).map(([name, data]) => ({ name, data, deflate: true })),
      );
    const out = await parsed(
      nested({ "README.md": "# Read me\n", "shots/one.jpg": "jpeg", "topics/x.md": "# X\n" }),
    );
    expect(out).toEqual({ ok: true, source: "idem", services: ["gmail", "holded"], items: IDEM_ITEMS });
    // One folder more above both.
    const deeper = await parsed(nested({ "notes/topics/old/memory.md": "", "a/b/c.txt": "c" }));
    expect(deeper.items).toEqual(IDEM_ITEMS);
    // Two memories side by side: we don't choose one and lose the other in silence.
    expect(await parseExport(nested({ "copy/memory.md": "# Copy\n", "copy/topics/a.md": "# A\n" }))).toEqual({
      ok: false,
      code: "unknown_archive",
    });
  });

  it("skips IDEM's own heartbeat job, and keeps the person's jobs", async () => {
    const out = await parsed(
      idemZip({ ...IDEM_FILES, "jobs/heartbeat.md": '---\nschedule: ["*/30 * * * *"]\n---\nCheck in.\n' }),
    );
    expect(out.items).toEqual(IDEM_ITEMS);
  });

  it("a long file comes whole; one over 1 MiB says it was cut", async () => {
    const line = "A line about the bakery.\n";
    const long = line.repeat(8_000); // 200 KB
    const huge = line.repeat(50_000); // 1.25 MB
    const out = await parsed(idemZip({ "memory.md": long, "topics/huge.md": huge }, false));
    expect(out.items[0]).toEqual({ kind: "memory", title: "memory", text: long.trim(), date: null });
    expect(out.items[1]?.cut).toBe(true);
    expect(Buffer.byteLength(out.items[1]?.text ?? "")).toBeLessThanOrEqual(
      ASSISTANT_IMPORT_CAPS.fileTextBytes,
    );
    expect(huge.startsWith(out.items[1]?.text ?? "-")).toBe(true);
    expect(out.leftOut).toBeUndefined();
  });

  it("files that don't fit in one import are counted", async () => {
    const topics = Object.fromEntries(
      Array.from({ length: 310 }, (_, i) => [`topics/t${String(i).padStart(3, "0")}.md`, `Topic ${i}.\n`]),
    );
    const many = await parsed(idemZip({ "memory.md": "Hello.\n", ...topics }));
    expect(many.items).toHaveLength(300);
    expect(many.leftOut).toBe(11);
    const big = "A line about the bakery.\n".repeat(40_000); // 1 MB each
    const heavy = await parsed(
      idemZip(
        {
          "memory.md": "Hello.\n",
          ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`topics/b${i}.md`, big])),
          "topics/z.md": "Small.\n",
        },
        false,
      ),
    );
    // The small one after the big ones still fits.
    expect(heavy.items.at(-1)?.title).toBe("z");
    expect(heavy.items.length + (heavy.leftOut ?? 0)).toBe(7);
    expect(heavy.leftOut).toBeGreaterThan(0);
  });

  it("titles come from the first # heading, then the frontmatter name or description, else the file stem as plain text", async () => {
    const out = await parsed(
      idemZip({
        "memory.md": "",
        "topics/a.md":
          "---\nname: From name\ndescription: From description\n---\nIntro line\n# From heading\nBody\n",
        "topics/b.md": "---\nname: From name\ndescription: From description\n---\nBody\n",
        "topics/c.md": '---\ndescription: "From \\"description\\""\n---\nBody\n',
        "topics/d d.md": "Body\n",
        "skills/plain-skill/SKILL.md": "Body\n",
      }),
    );
    expect(out.items.map((i) => [i.kind, i.title])).toEqual([
      ["topic", "From heading"],
      ["topic", "From name"],
      ["topic", 'From "description"'],
      ["topic", "d d"],
      ["skill", "plain-skill"],
    ]);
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

  it("an empty Claude archive and an IDEM folder with nothing in its files answer nothing_found", async () => {
    const claude = zipOf([
      { name: "conversations.json", data: "[]" },
      { name: "users.json", data: "[]" },
      { name: "projects.json", data: "[]" },
    ]);
    expect(await parseExport(claude)).toEqual({ ok: false, code: "nothing_found" });
    const idem = zipOf([
      { name: "idem-export/memory.md", data: "   \n" },
      { name: "idem-export/topics/a.md", data: "---\nname: Empty\n---\n" },
      { name: "idem-export/idem/mcp/gmail.md", data: "# Gmail" },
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
