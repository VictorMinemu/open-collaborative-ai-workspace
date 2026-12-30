import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Static guard (Phase 07.23, D-16, research §Q1 and Pitfall 1): code that branches on a conversation kind asks the
 * `@ocw/contracts` kind predicates (`packages/contracts/src/conversation-kinds.ts`) instead of carrying its own list,
 * so a new kind is decided once in `CONVERSATION_KIND_TRAITS` and can never silently fall into channel (or DM)
 * semantics at a site that forgot it.
 *
 * The scan covers every non-test `.ts` under `apps/api/src`. A hit is
 * - `KIND_LIST`: an array literal of string literals holding both `"dm"` and `"group"` (any line layout), or
 * - `KIND_COMPARE`: a kind compared with `"dm"`, `"group"` or `"ai_chat"`: `x.kind === "dm"` (either side, `==`, `!=`,
 *   any `…kind` / `…Kind` name), Drizzle `eq(…kind, "dm")` / `ne(…kind, "dm")`, a `case "dm":` arm, or SQL
 *   `kind = 'dm'`, `kind <> 'dm'`, `kind in ('dm', 'group')`.
 * Comment lines are skipped. A file that imports one of `PREDICATES` from `@ocw/contracts` (a value import) is exempt:
 * its remaining literals handle a kind's own semantics next to the shared decisions. Every other hit's file must be in
 * `ALLOWLIST` with a one-line reason; an entry whose file no longer has a hit fails as stale, so the list only shrinks
 * deliberately.
 *
 * Proof hook (07.23-15 Task 2): `OCW_KIND_GUARD_EXTRA_ROOT=<dir>` adds the non-test `.ts` files of `<dir>` (e.g. a
 * scratch copy in the OS temp dir holding `const _probe = ["dm", "group"] as const;`) to the "no API file" scan, so
 * the guard can be shown failing on a new literal without touching the tree. Unset (always, in CI) it scans
 * `apps/api/src` alone. Never point it inside the repository, and never commit a probe.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const API = join(ROOT, "apps/api/src");
const EXTRA_ROOT = process.env.OCW_KIND_GUARD_EXTRA_ROOT?.trim() || null;

/** The contracts exports that make a file a predicate user (D-16). */
const PREDICATES = [
  "isFlatKind",
  "isDirectKind",
  "isPrivateBotChat",
  "capabilityKindOf",
  "FLAT_KINDS",
  "DIRECT_KINDS",
  "PRIVATE_BOT_CHAT_KINDS",
] as const;

/** Files that keep a literal kind switch, each with why it is not a shared kind decision. Repo-relative paths. */
const ALLOWLIST: ReadonlyArray<Readonly<Record<"file" | "reason", string>>> = [
  {
    file: "apps/api/src/modules/agent/personal.ts",
    reason: "finds each personal agent's DM (its first chat) by `dm_key`, which only `dm` rows carry",
  },
  {
    file: "apps/api/src/modules/chat/agent-chat-list.ts",
    reason: "refuses to archive the agent's first chat, which is exactly its `dm` (ADR-0156)",
  },
  {
    file: "apps/api/src/modules/chat/agent-chat-staged.ts",
    reason:
      "finds the personal agent's DM, where a new chat's files are staged, by `dm_key`, which only `dm` rows carry",
  },
  {
    file: "apps/api/src/modules/agent-channel/accounts-here.ts",
    reason:
      "an AI chat's readers come from its grants; `dm` is the scope `memberAccountFacts` already resolved, not a kind",
  },
  {
    file: "apps/api/src/modules/agent-channel/browser.ts",
    reason:
      "an AI chat's audience comes from its grants (`audienceOf`, ADR-0019); every other kind from its members",
  },
  {
    file: "apps/api/src/modules/agent-channel/connectors.ts",
    reason:
      "an AI chat's audience comes from its grants (`audienceOf`, ADR-0019); every other kind from its members",
  },
  {
    file: "apps/api/src/modules/agent-channel/conversations-open.ts",
    reason:
      "`dm` here is an automation target kind: only a WhatsApp follow-up opens chats in it (ADR-0145, Phase 34 D-04)",
  },
  {
    file: "apps/api/src/modules/agent-channel/http-requests.ts",
    reason:
      "an AI chat's audience comes from its grants (`audienceOf`, ADR-0019); every other kind from its members",
  },
  {
    file: "apps/api/src/modules/agent-channel/tool-calls.ts",
    reason:
      "an AI chat's audience comes from its grants (`audienceOf`, ADR-0019); every other kind from its members",
  },
  {
    file: "apps/api/src/modules/agent-channel/task-routes.ts",
    reason: "a long bot task never runs in an AI chat (ADR-0042); every other kind follows the turn's tools",
  },
  {
    file: "apps/api/src/modules/ai-chat/members.ts",
    reason: "the AI chat module reacts only to its own kind (ADR-0019 persona activity)",
  },
  {
    file: "apps/api/src/modules/ai-chat/service.ts",
    reason: "the AI chat module checks a retried client message belongs to its own kind (ADR-0019)",
  },
  {
    file: "apps/api/src/modules/artifact/attachments.ts",
    reason:
      "posting a file in an AI chat is decided by `ai_chat.use` on its grants (ADR-0019/0024); kinds come from `AGENT_POSTABLE_KINDS`",
  },
  {
    file: "apps/api/src/modules/automation/access.ts",
    reason:
      "`dm` here is an automation target kind (the bot's private chat, ADR-0028, D-15), not a conversation kind",
  },
  {
    file: "apps/api/src/modules/automation/escalation.ts",
    reason:
      "`dm` here is an automation target kind (the bot's private chat, ADR-0028), not a conversation kind",
  },
  {
    file: "apps/api/src/modules/automation/fan-out.ts",
    reason:
      "`dm` here is an automation target kind: a WhatsApp follow-up opens its agent chats there (ADR-0145, D-04)",
  },
  {
    file: "apps/api/src/modules/automation/service.ts",
    reason:
      "switches on the automation target kind (`dm` = the bot's private chat, ADR-0028), not a conversation kind",
  },
  {
    file: "apps/api/src/modules/automation/targets.ts",
    reason:
      "switches on the automation target kind (`dm` = the DM or a new agent chat, D-15), not a conversation kind",
  },
  {
    file: "apps/api/src/modules/bot-capabilities/whatsapp-offer.ts",
    reason:
      "`scopeKind` is turn-policy's `memoryScopeKind`, which already judges an agent chat like the owner's DM",
  },
  {
    file: "apps/api/src/modules/chat/access.ts",
    reason:
      "the readable set (P-03): AI chat grants and `ai_chat.read` (ADR-0019/0024), the default kinds, facts kind as `channelFacts` (agent_chat → dm)",
  },
  {
    file: "apps/api/src/modules/chat/agent-chats.ts",
    reason:
      "compares `agent_chats.origin_kind` (`dm` = the agent's first chat, D-02), not a conversation kind",
  },
  {
    file: "apps/api/src/modules/hr/inputs.ts",
    reason:
      "HR inputs cite files from the HR agent's kinds; agent chats are personal-bot only and stay out (ADR-0054, §Q1 #25)",
  },
  {
    file: "apps/api/src/modules/hr/month-kind.ts",
    reason:
      "the HR agent is an organization bot and never has agent chats (`agent_chat_agent_guard`, ADR-0054, §Q1 #25)",
  },
  {
    file: "apps/api/src/modules/notification/recipients.ts",
    reason:
      "`convKind` is the message kind already mapped by `messageKindOf` (agent_chat → dm), never a stored kind",
  },
  {
    file: "apps/api/src/modules/organization/permissions/policy.ts",
    reason:
      "the resolver's `ChannelFacts` kind (channel/dm/group/ai_chat) becomes states; callers map stored kinds first",
  },
  {
    file: "apps/api/src/modules/search/service.ts",
    reason:
      "AI chat answers and the AI chats section are that kind's own (ADR-0019); every kind is searched via the readable set",
  },
];

const DIRECTIONS = "use the @ocw/contracts kind predicates (D-16) or allowlist with a reason";

// The kinds a switch names.
const K = `["'](?:${["dm", "group", "ai_chat"].join("|")})["']`;
/** An array literal made only of string literals (multi-line too). */
const KIND_LIST = /\[\s*(?:["'][\w-]*["']\s*,\s*)*["'][\w-]*["']\s*,?\s*\]/g;
const KIND_COMPARE: readonly RegExp[] = [
  new RegExp(`\\b\\w*kind\\s*[!=]==?\\s*${K}`, "i"),
  new RegExp(`${K}\\s*[!=]==?\\s*[\\w.?]*kind\\b`, "i"),
  new RegExp(`\\b(?:eq|ne)\\(\\s*[\\w.]*kind\\s*,\\s*${K}`, "i"),
  new RegExp(`\\bcase\\s+${K}\\s*:`),
  /\bkind\s*(?:=|<>|!=)\s*'(?:dm|group|ai_chat)'/i,
  /\bkind\s+(?:not\s+)?in\s*\([^)]*'(?:dm|group)'/i,
];

const isCommentLine = (line: string) => /^\s*(?:\/\/|\/\*|\*)/.test(line);

/** Line (1-based) and code of every literal kind switch in `code`, one per line, in line order. */
export function kindSwitches(code: string): Array<{ line: number; text: string }> {
  const lines = code.split("\n");
  const hit = new Set<number>();
  for (const m of code.matchAll(KIND_LIST)) {
    const names = new Set((m[0].match(/["'][\w-]*["']/g) ?? []).map((s) => s.slice(1, -1)));
    if (!names.has("dm") || !names.has("group")) continue;
    const line = code.slice(0, m.index).split("\n").length;
    if (!isCommentLine(lines[line - 1] ?? "")) hit.add(line);
  }
  lines.forEach((text, i) => {
    if (!isCommentLine(text) && KIND_COMPARE.some((p) => p.test(text))) hit.add(i + 1);
  });
  return [...hit].sort((a, b) => a - b).map((line) => ({ line, text: (lines[line - 1] ?? "").trim() }));
}

/** True when `code` imports (as a value) one of the contracts kind predicates. */
export function usesKindPredicates(code: string): boolean {
  for (const m of code.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']@ocw\/contracts["']/g)) {
    if (m[1]) continue; // a type-only import decides nothing
    for (const part of (m[2] ?? "").split(",")) {
      const p = part.trim();
      if (p.startsWith("type ")) continue;
      const name = p.split(/\s+as\s+/)[0]?.trim();
      if (name && (PREDICATES as readonly string[]).includes(name)) return true;
    }
  }
  return false;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const rel = (file: string) => relative(ROOT, file).split("\\").join("/");

/** Every file with a literal kind switch that does not use the predicates, with its `file:line  code` hits. */
function unexemptHits(files: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    if (usesKindPredicates(code)) continue;
    const hits = kindSwitches(code);
    if (hits.length > 0)
      out.set(
        rel(file),
        hits.map((h) => `${rel(file)}:${h.line}  ${h.text}`),
      );
  }
  return out;
}

describe("conversation kind guard (D-16)", () => {
  it("self-check: finds a literal kind list and a kind comparison, not a predicate call", () => {
    const fixture = [
      'const KINDS = ["channel", "dm", "group"] as const;',
      "function f(conv: { kind: string }) {",
      '  if (conv.kind === "dm") return 1;',
      "  return 0;",
      "}",
    ].join("\n");
    expect(kindSwitches(fixture).map((h) => h.line)).toEqual([1, 3]);
    expect(kindSwitches('if (isPrivateBotChat(conv.kind)) return "dm";')).toEqual([]);
  });

  it("self-check: every switch form is caught; comments and look-alikes are not", () => {
    const caught = [
      'const L = [\n  "channel",\n  "dm",\n  "group",\n];',
      'if (["dm", "dm_shared", "group"].includes(k)) return;',
      "inArray(conversations.kind, ['dm', 'group'])",
      'if (turn.conversationKind !== "ai_chat") return;',
      'const g = "group" === conv.kind;',
      'x = row.kind == "group";',
      '.where(eq(conversations.kind, "dm"))',
      'and(ne(conversations.kind, "ai_chat"), x)',
      'switch (k) {\n  case "group":\n    break;\n}',
      "sql`select 1 from app.conversations c where c.kind = 'ai_chat'`",
      "sql`where kind <> 'dm'`",
      "sql`where kind in ('channel', 'dm', 'group')`",
    ];
    for (const code of caught) expect(kindSwitches(code).length, code).toBeGreaterThan(0);
    const clean = [
      '// a kind === "dm" comparison in a comment',
      " * the DM (`kind = 'dm'`) in a doc comment",
      'const ACTIONS = ["dm", "channel"] as const;',
      'if (conv.kind === "channel") return;',
      'if (delivery === "dm") return;',
      "const members = [a, b];",
      'return { kind: "dm" };',
      'const msg = "group";',
    ];
    for (const code of clean) expect(kindSwitches(code), code).toEqual([]);
  });

  it("self-check: only a value import of a contracts predicate exempts a file", () => {
    expect(usesKindPredicates('import { isFlatKind, type ConversationKind } from "@ocw/contracts";')).toBe(
      true,
    );
    expect(
      usesKindPredicates('import {\n  Ok,\n  PRIVATE_BOT_CHAT_KINDS as KINDS,\n} from "@ocw/contracts";'),
    ).toBe(true);
    expect(usesKindPredicates('import type { FlatKind } from "@ocw/contracts";')).toBe(false);
    expect(usesKindPredicates('import { type FlatKind, Ok } from "@ocw/contracts";')).toBe(false);
    expect(usesKindPredicates('import { isFlatKind } from "./local-copy";')).toBe(false);
  });

  it("every allowlist entry names an API file and a reason, once", () => {
    const files = ALLOWLIST.map((a) => a.file);
    expect(new Set(files).size).toBe(files.length);
    for (const a of ALLOWLIST) {
      expect(a.file).toMatch(/^apps\/api\/src\/.+\.ts$/);
      expect(a.reason.trim().length, a.file).toBeGreaterThan(10);
    }
  });

  it("no API file switches on a conversation kind without the predicates or an allowlist reason", () => {
    const hits = unexemptHits([...walk(API), ...(EXTRA_ROOT ? walk(EXTRA_ROOT) : [])]);
    const allowed = new Set(ALLOWLIST.map((a) => a.file));
    const unlisted = [...hits].filter(([file]) => !allowed.has(file)).flatMap(([, lines]) => lines);
    expect(unlisted, `${DIRECTIONS}:\n${unlisted.join("\n")}`).toEqual([]);
  });

  it("the allowlist has no stale entry", () => {
    const hits = unexemptHits(walk(API));
    const stale = ALLOWLIST.filter((a) => !hits.has(a.file)).map((a) => a.file);
    expect(stale, `stale allowlist entry (no kind literal left in the file): ${stale.join(", ")}`).toEqual(
      [],
    );
  });
});
