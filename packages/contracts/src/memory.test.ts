import { describe, expect, it } from "vitest";
import {
  AgentChannelMemoryList,
  AgentChannelMemoryListResponse,
  AgentChannelMemoryPropose,
  AgentChannelMemoryProposeResponse,
  AgentChannelMemoryRead,
  AgentChannelMemoryReadResponse,
  AgentChannelMemoryWrite,
  AgentChannelMemoryWriteResponse,
  MemoryToolRefusal,
} from "./agent-channel";
import { BUILTIN_TOOLS, isDangerousToolName, TurnContext } from "./bot-capabilities";
import {
  AgentChannelProfilePropose,
  AgentChannelProfileProposeResponse,
  CreateMemoryFileRequest,
  hasProfileControlCharacter,
  isUnderFolder,
  MEMORY_LIMITS,
  MEMORY_ROOT_FILE,
  MEMORY_ROOT_TEMPLATE,
  MemoryChangedEvent,
  MemoryErrorCode,
  MemoryFile,
  MemoryFileMeta,
  MemoryFolder,
  MemoryPath,
  type MemoryPathError,
  MemoryProposalView,
  maskSample,
  memoryPathKey,
  PROFILE_FILE_NAME,
  PROFILE_REFUSAL_CODES,
  PROFILE_SECTIONS,
  PROFILE_SENTENCES,
  ProfileSaveRequest,
  ProfileSaveResponse,
  ProfileSections,
  parseMemoryFolder,
  parseMemoryPath,
  parseProfileMarkdown,
  renderProfileMarkdown,
  SensitiveFinding,
  SensitiveSpan,
  UpdateMemoryFileRequest,
} from "./memory";
import { GrowthStyle } from "./memory-growth";
import { CreatePermissionRuleRequest, PermissionRule } from "./organization";
import { EventTypes } from "./realtime";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const now = "2026-10-12T10:00:00.000Z";

describe("parseMemoryPath (MEM-01, D-01, Pitfall 4)", () => {
  it.each([
    "MEMORY.md",
    "clients/acme.md",
    "people/Ana Pérez.md",
    "a/b/c/d/e/f/g/h.md",
    "topics/2026-10_q4.md",
  ])("accepts %j unchanged", (input) => {
    expect(parseMemoryPath(input)).toEqual({ ok: true, path: input });
  });

  it("returns the NFC spelling for an NFD input", () => {
    const nfc = "café.md".normalize("NFC");
    const nfd = "café.md".normalize("NFD");
    expect(nfd).not.toBe(nfc);
    expect(parseMemoryPath(nfd)).toEqual({ ok: true, path: nfc });
    expect(parseMemoryPath(nfc)).toEqual({ ok: true, path: nfc });
  });

  const nine = "a/b/c/d/e/f/g/h/i.md";
  // Five valid segments, 255 + 1 characters in total (no segment over 64, depth 5).
  const long = `${["x".repeat(60), "y".repeat(60), "z".repeat(60), "w".repeat(60)].join("/")}/${"v".repeat(9)}.md`;

  it.each<[string, string, MemoryPathError]>([
    ["empty", "", "empty"],
    ["absolute", "/a.md", "absolute"],
    ["backslash", "a\\b.md", "backslash"],
    ["parent in the middle", "a/../b.md", "dot_segment"],
    ["current dir", "./a.md", "dot_segment"],
    ["parent first", "../x.md", "dot_segment"],
    ["dots only", ".../x.md", "dot_segment"],
    ["encoded parent", "%2e%2e/a.md", "percent"],
    ["encoded space", "a%20b.md", "percent"],
    ["double slash", "a//b.md", "empty_segment"],
    ["trailing slash", "a/", "trailing_slash"],
    ["leading space", " a.md", "segment_space"],
    ["trailing space in a folder", "a /b.md", "segment_space"],
    ["NUL", "a\u0000.md", "control"],
    ["line feed", "a\n.md", "control"],
    ["bidi override", "a‮b.md", "control"],
    ["colon", "a/b:c.md", "segment_charset"],
    ["angle brackets", "a/<b>.md", "segment_charset"],
    ["65-character segment", `${"s".repeat(62)}.md`, "segment_length"],
    ["nine levels", nine, "depth"],
    ["256 characters", long, "length"],
    ["not markdown", "notes.txt", "extension"],
    ["uppercase extension", "notes.MD", "extension"],
  ])("rejects %s with %j", (_label, input, reason) => {
    expect(parseMemoryPath(input)).toEqual({ ok: false, reason });
  });

  it("the fixtures above have the shape their names claim", () => {
    expect(`${"s".repeat(62)}.md`).toHaveLength(65);
    expect(long).toHaveLength(MEMORY_LIMITS.pathChars + 1);
    for (const seg of long.split("/")) expect(seg.length).toBeLessThanOrEqual(MEMORY_LIMITS.segmentChars);
    expect(nine.split("/")).toHaveLength(MEMORY_LIMITS.depth + 1);
  });

  it("never repairs and is deterministic", () => {
    for (const input of ["a//b.md", " a.md", "a/../b.md", "people/Ana Pérez.md"]) {
      expect(parseMemoryPath(input)).toEqual(parseMemoryPath(input));
    }
    const ok = parseMemoryPath("people/Ana Pérez.md");
    expect(ok.ok && ok.path).toBe("people/Ana Pérez.md");
  });

  it("MemoryPath wraps the parser: canonical output, the reason as the issue message", () => {
    expect(MemoryPath.parse("café.md".normalize("NFD"))).toBe("café.md".normalize("NFC"));
    const bad = MemoryPath.safeParse("a/../b.md");
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe("dot_segment");
  });

  it("MEMORY.md is the root file and its template is a heading", () => {
    expect(MEMORY_ROOT_FILE).toBe("MEMORY.md");
    expect(MEMORY_ROOT_TEMPLATE).toBe("# Memory\n");
    expect(parseMemoryPath(MEMORY_ROOT_FILE).ok).toBe(true);
  });
});

describe("folder prefixes for rules (MEM-07, D-04)", () => {
  it("parses folder forms", () => {
    expect(parseMemoryFolder("hr/")).toEqual({ ok: true, folder: "hr/" });
    expect(parseMemoryFolder("hr/payroll/")).toEqual({ ok: true, folder: "hr/payroll/" });
    expect(parseMemoryFolder("hr")).toEqual({ ok: false, reason: "missing_slash" });
    expect(parseMemoryFolder("/hr/")).toEqual({ ok: false, reason: "absolute" });
    expect(parseMemoryFolder("../")).toEqual({ ok: false, reason: "dot_segment" });
    expect(parseMemoryFolder("hr//")).toEqual({ ok: false, reason: "empty_segment" });
    expect(parseMemoryFolder("")).toEqual({ ok: false, reason: "empty" });
    expect(MemoryFolder.parse("HR/")).toBe("HR/");
    expect(MemoryFolder.safeParse("hr").error?.issues[0]?.message).toBe("missing_slash");
  });

  it("matches case-insensitively on segment boundaries only", () => {
    expect(isUnderFolder("HR/a.md", "hr/")).toBe(true);
    expect(isUnderFolder("hr/x/b.md", "hr/")).toBe(true);
    expect(isUnderFolder("hr/a.md", "HR/")).toBe(true);
    expect(isUnderFolder("hr-public/a.md", "hr/")).toBe(false);
    expect(isUnderFolder("hr.md", "hr/")).toBe(false);
    expect(isUnderFolder("x/hr/a.md", "hr/")).toBe(false);
  });

  it("memoryPathKey is the lowercase uniqueness key", () => {
    expect(memoryPathKey("Clients/Acme.md")).toBe("clients/acme.md");
    expect(memoryPathKey("café.md".normalize("NFD"))).toBe("café.md".normalize("NFC"));
  });
});

describe("memory file DTOs (MEM-01)", () => {
  const actor = { kind: "user", id, displayName: "Ana Pérez", onBehalfOf: null } as const;

  it("a MemoryFile round-trips", () => {
    const file = {
      id,
      scopeId: id,
      path: "clients/acme.md",
      version: 3,
      bytes: 12,
      updatedAt: now,
      updatedBy: actor,
      content: "# Acme\nhello",
      viewerCan: ["read", "write"],
    };
    expect(MemoryFile.parse(file)).toEqual(file);
    const agentEdit = {
      ...file,
      updatedBy: { kind: "agent", id, displayName: "Scout", onBehalfOf: { id, displayName: "Sam Lee" } },
    };
    expect(MemoryFile.parse(agentEdit)).toEqual(agentEdit);
    expect(MemoryFile.safeParse({ ...file, path: "../x.md" }).success).toBe(false);
  });

  it("content limits count UTF-8 bytes, not characters", () => {
    const max = MEMORY_LIMITS.fileBytes;
    expect(max).toBe(262_144);
    const fits = "é".repeat(max / 2); // 2 bytes each
    const over = "é".repeat(max / 2 + 1); // still far fewer characters than `max`
    expect(over.length).toBeLessThan(max);
    expect(UpdateMemoryFileRequest.safeParse({ content: fits, expectedVersion: 1 }).success).toBe(true);
    expect(UpdateMemoryFileRequest.safeParse({ content: over, expectedVersion: 1 }).success).toBe(false);
    expect(CreateMemoryFileRequest.safeParse({ path: "a.md", content: over }).success).toBe(false);
    expect(CreateMemoryFileRequest.safeParse({ path: "a.txt", content: "" }).success).toBe(false);
  });
});

describe("sensitive findings and the proposal view (MEM-05, UI-SPEC R5)", () => {
  const finding = {
    kind: "email",
    severity: "warn",
    source: "builtin",
    count: 2,
    samples: ["a•••@acme.com"],
    lines: [3],
  };

  it("a finding holds at most three masked samples and twenty lines", () => {
    expect(SensitiveFinding.parse(finding)).toEqual(finding);
    expect(SensitiveFinding.safeParse({ ...finding, samples: ["a", "b", "c", "d"] }).success).toBe(false);
    expect(
      SensitiveFinding.safeParse({ ...finding, lines: Array.from({ length: 21 }, (_, i) => i + 1) }).success,
    ).toBe(false);
    expect(SensitiveFinding.safeParse({ ...finding, severity: "critical" }).success).toBe(false);
    expect(
      SensitiveFinding.parse({
        kind: "extended_scan_unavailable",
        severity: "info",
        source: "presidio",
        count: 0,
        samples: [],
        lines: [],
      }).kind,
    ).toBe("extended_scan_unavailable");
  });

  it("spans are offsets into the scanned text", () => {
    expect(SensitiveSpan.parse({ kind: "iban", start: 0, end: 4 })).toEqual({
      kind: "iban",
      start: 0,
      end: 4,
    });
    expect(SensitiveSpan.safeParse({ kind: "iban", start: 4, end: 4 }).success).toBe(false);
    expect(SensitiveSpan.safeParse({ kind: "iban", start: -1, end: 4 }).success).toBe(false);
  });

  const view = {
    proposalId: id,
    scope: { id, kind: "org", label: "Autofy Labs" },
    path: "policies/travel.md",
    op: "create",
    baseVersion: null,
    currentVersion: null,
    base: null,
    proposed: "Ask ana@acme.com",
    linesAdded: 1,
    linesRemoved: 0,
    findings: [finding],
    spans: [{ kind: "email", start: 4, end: 16 }],
    readerCount: 40,
    tainted: true,
    reason: null,
    requestedBy: { agent: { id, displayName: "Scout" }, forUser: { id, displayName: "Sam Lee" } },
  };

  it("a proposal view needs its spans", () => {
    expect(MemoryProposalView.parse(view)).toEqual(view);
    const { spans: _spans, ...noSpans } = view;
    expect(MemoryProposalView.safeParse(noSpans).success).toBe(false);
    expect(MemoryProposalView.safeParse({ ...view, spans: Array(201).fill(view.spans[0]) }).success).toBe(
      false,
    );
    expect(MemoryProposalView.safeParse({ ...view, reason: "x".repeat(281) }).success).toBe(false);
  });

  it.each<[Parameters<typeof maskSample>[0], string, string, string]>([
    ["iban", "ES91 2100 0418 4502 0005 1332", "ES91 •••• 1332", "0418"],
    ["iban", "ES9121000418450200051332", "ES91 •••• 1332", "0418"],
    ["payment_card", "4111 1111 1111 1111", "•••• 1111", "1111 1111 1111"],
    ["es_nif", "12345678Z", "•••••678Z", "12345"],
    ["es_nie", "X1234567L", "•••••567L", "X1234"],
    ["email", "ana@acme.com", "a•••@acme.com", "ana"],
    ["phone", "+34 612 345 678", "+34 ••• ••• 678", "612"],
    ["phone", "612345678", "••• ••• 678", "612"],
    ["person", "Ana Pérez", "A••• P•••", "Pérez"],
    ["secret", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "sk-a••••", "api03"],
  ])("maskSample(%s, %j) is %j and hides the middle", (kind, value, masked, middle) => {
    const out = maskSample(kind, value);
    expect(out).toBe(masked);
    expect(out).not.toContain(middle);
    expect(out).not.toBe(value);
  });

  it("maskSample never returns a short value in full", () => {
    for (const kind of ["secret", "person", "location", "ip_address", "email", "phone"] as const) {
      for (const v of ["ab", "x@y", "1"]) expect(maskSample(kind, v), `${kind} ${v}`).not.toContain(v);
    }
    expect(maskSample("ip_address", "192.168.10.42")).toBe("192.•••.•••.•••");
    expect(maskSample("extended_scan_unavailable", "anything")).toBe("");
  });

  it("memory.changed carries ids and a version only; error codes are fixed", () => {
    expect(EventTypes.memoryChanged).toBe("memory.changed");
    expect(MemoryChangedEvent.parse({ scopeId: id, fileId: id, version: 3 })).toEqual({
      scopeId: id,
      fileId: id,
      version: 3,
    });
    expect(MemoryErrorCode.options).toEqual([
      "memory_path_invalid",
      "memory_version_conflict",
      "memory_path_exists",
      "memory_root_file",
      "memory_file_too_large",
      "memory_scope_full",
      "secret_detected",
      "memory_not_found",
      // 07.26 (D-49, D-54, D-56).
      "profile_card_only",
      "outside_content_root",
      "profile_too_large",
    ]);
  });
});

describe("turn memory files and memory tools (MEM-04, D-02)", () => {
  const turn = {
    tools: ["ocw_memory_read"],
    toolFlags: {},
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
  };
  const file = {
    scopeKind: "personal",
    scopeId: id,
    path: "MEMORY.md",
    version: 2,
    content: "# Memory\n- likes tea\n",
    truncated: false,
  };

  it("an old turn without memoryFiles parses; a new one carries up to three files of at most 8 KiB (07.26 D-53)", () => {
    expect(TurnContext.parse(turn).memoryFiles).toBeUndefined();
    const two = { ...turn, memoryFiles: [file, { ...file, scopeKind: "agent" }] };
    expect(TurnContext.parse(two)).toEqual(two);
    const three = { ...turn, memoryFiles: [{ ...file, path: "PROFILE.md", role: "profile" }, file, file] };
    expect(TurnContext.parse(three)).toEqual(three);
    expect(TurnContext.safeParse({ ...turn, memoryFiles: [file, file, file, file] }).success).toBe(false);
    const big = { ...file, content: "é".repeat(MEMORY_LIMITS.turnFileBytes / 2 + 1) };
    expect(TurnContext.safeParse({ ...turn, memoryFiles: [big] }).success).toBe(false);
  });

  it("the four memory tools are built-ins that are never flagged dangerous", () => {
    expect(BUILTIN_TOOLS).toMatchObject({
      memorySave: "ocw_memory_save",
      memoryList: "ocw_memory_list",
      memoryRead: "ocw_memory_read",
      memoryWrite: "ocw_memory_write",
      memoryPropose: "ocw_memory_propose",
    });
    for (const t of ["ocw_memory_list", "ocw_memory_read", "ocw_memory_write", "ocw_memory_propose"]) {
      expect(isDangerousToolName(t), t).toBe(false);
    }
    // The word filter still catches a filesystem-looking name (why the tools are not called *_write_file).
    expect(isDangerousToolName("ocw_memory_write_file")).toBe(true);
  });

  const base = { eventId: id, agentId: id };

  it("requests never carry an owner or user id", () => {
    const requests = [
      [AgentChannelMemoryList, { ...base }],
      [AgentChannelMemoryRead, { ...base, scope: "personal", path: "MEMORY.md" }],
      [
        AgentChannelMemoryWrite,
        { ...base, scope: "personal", path: "MEMORY.md", mode: "append", content: "- x" },
      ],
      [AgentChannelMemoryPropose, { ...base, scope: id, path: "a.md", op: "create", content: "x" }],
    ] as const;
    for (const [schema, body] of requests) {
      expect(schema.safeParse(body).success, JSON.stringify(body)).toBe(true);
      expect(schema.safeParse({ ...body, userId: id }).success).toBe(false);
      expect(schema.safeParse({ ...body, ownerUserId: id }).success).toBe(false);
    }
  });

  it("write targets only the agent's own scopes; paths go through MemoryPath", () => {
    const write = { ...base, path: "notes/a.md", mode: "replace", content: "x", expectedVersion: 2 };
    expect(AgentChannelMemoryWrite.safeParse({ ...write, scope: "agent" }).success).toBe(true);
    expect(AgentChannelMemoryWrite.safeParse({ ...write, scope: id }).success).toBe(false);
    expect(AgentChannelMemoryRead.safeParse({ ...base, scope: id, path: "../x.md" }).success).toBe(false);
    expect(AgentChannelMemoryList.safeParse({ ...base, scope: "agent", folder: "notes" }).success).toBe(
      false,
    );
    expect(AgentChannelMemoryList.safeParse({ ...base, scope: "agent", folder: "notes/" }).success).toBe(
      true,
    );
    expect(AgentChannelMemoryList.safeParse({ ...base, scope: "everyone" }).success).toBe(false);
    expect(
      AgentChannelMemoryPropose.safeParse({
        ...base,
        scope: id,
        path: "a.md",
        op: "create",
        content: "x",
        reason: "x".repeat(281),
      }).success,
    ).toBe(false);
  });

  it("responses are a result or a named refusal", () => {
    expect(AgentChannelMemoryReadResponse.parse({ refused: "audience_too_wide" })).toEqual({
      refused: "audience_too_wide",
    });
    expect(
      AgentChannelMemoryReadResponse.parse({ file: { path: "a.md", version: 1, content: "x" } }),
    ).toEqual({
      file: { path: "a.md", version: 1, content: "x" },
    });
    expect(AgentChannelMemoryWriteResponse.parse({ fileId: id, version: 2 })).toEqual({
      fileId: id,
      version: 2,
    });
    expect(AgentChannelMemoryProposeResponse.parse({ approvalId: id, findings: [], readerCount: 3 })).toEqual(
      {
        approvalId: id,
        findings: [],
        readerCount: 3,
      },
    );
    expect(AgentChannelMemoryListResponse.parse({ refused: "memory_off" })).toEqual({
      refused: "memory_off",
    });
    expect(AgentChannelMemoryListResponse.safeParse({ refused: "nope" }).success).toBe(false);
    expect(MemoryToolRefusal.options).toContain("own_scope_only");
    // 18 since 07.26 (D-56): profile_card_only.
    expect(MemoryToolRefusal.options).toHaveLength(18);
  });
});

describe("per-folder rules (MEM-07, D-04)", () => {
  const rule = { subjectKind: "everyone", effect: "deny" } as const;

  it("a path prefix is a folder and applies only to memory permissions", () => {
    expect(
      CreatePermissionRuleRequest.parse({ ...rule, permission: "memory.read", pathPrefix: "hr/" }).pathPrefix,
    ).toBe("hr/");
    expect(
      CreatePermissionRuleRequest.safeParse({ ...rule, permission: "memory.*", pathPrefix: "hr/x/" }).success,
    ).toBe(true);
    expect(
      CreatePermissionRuleRequest.safeParse({ ...rule, permission: "bot.read", pathPrefix: "hr/" }).success,
    ).toBe(false);
    expect(
      CreatePermissionRuleRequest.safeParse({ ...rule, permission: "memory.read", pathPrefix: "hr" }).success,
    ).toBe(false);
    expect(
      CreatePermissionRuleRequest.safeParse({ ...rule, permission: "memory.read", pathPrefix: "../" })
        .success,
    ).toBe(false);
    // Without a path the rule is unchanged (and defaults to the whole scope).
    expect(CreatePermissionRuleRequest.parse({ ...rule, permission: "bot.read" }).pathPrefix).toBeNull();
  });

  it("the rule DTO carries pathPrefix and still reads rows without it", () => {
    const row = {
      id,
      scopeUnitId: null,
      subjectKind: "everyone",
      subjectId: null,
      permission: "memory.read",
      tool: null,
      effect: "deny",
      createdBy: null,
      createdAt: now,
    };
    expect(PermissionRule.parse(row).pathPrefix).toBeNull();
    expect(PermissionRule.parse({ ...row, pathPrefix: "hr/" }).pathPrefix).toBe("hr/");
  });
});

describe("07.26 profile (D-06, D-07, D-17, D-56)", () => {
  const ana = {
    whoYouAre: "Ana Pérez, sales lead in Madrid.",
    toolsYouUse: "- Holded\n- Linear",
    goals: "Close the Q4 deals.",
  };

  it("names PROFILE.md, its 6 KiB cap and the ten sections in their D-03 order (Phase 33)", () => {
    expect(PROFILE_FILE_NAME).toBe("PROFILE.md");
    expect(MEMORY_LIMITS.profileBytes).toBe(6_144);
    expect(PROFILE_SECTIONS.map((s) => [s.key, s.heading])).toEqual([
      ["whoYouAre", "Who you are"],
      ["whatYouDo", "What you do"],
      ["people", "People you work with"],
      ["toolsYouUse", "Tools you use"],
      ["goals", "Goals"],
      ["howToTalkToYou", "How to talk to you"],
      ["howYouWrite", "How you write"],
      ["onMyOwn", "What I may do on my own"],
      ["alwaysAskFirst", "What I always ask first"],
      ["whenToReachYou", "When I reach out"],
    ]);
  });

  it("an old seven-section PROFILE.md (goals last) parses to the same sections; nothing is migrated (Phase 33 D-03)", () => {
    const old = [
      "## Who you are\nAna.\n",
      "## What you do\nSales.\n",
      "## Tools you use\nHolded.\n",
      "## How to talk to you\nShort.\n",
      "## What I may do on my own\nDrafts.\n",
      "## What I always ask first\nSending.\n",
      "## Goals\nClose Q4.\n",
    ].join("\n");
    expect(parseProfileMarkdown(old)).toEqual({
      sections: {
        whoYouAre: "Ana.",
        whatYouDo: "Sales.",
        toolsYouUse: "Holded.",
        howToTalkToYou: "Short.",
        onMyOwn: "Drafts.",
        alwaysAskFirst: "Sending.",
        goals: "Close Q4.",
      },
      other: "",
    });
    // Rendering with the new keys: People after What you do, Goals after Tools you use, When I reach out last.
    const md = renderProfileMarkdown({
      whenToReachYou: "Digest at 9.",
      goals: "Close Q4.",
      people: "Luis, my manager.",
      whatYouDo: "Sales.",
      toolsYouUse: "Holded.",
      howYouWrite: "Warm with clients.",
      alwaysAskFirst: "Sending.",
    });
    const order = [...md.matchAll(/^## (.+)$/gmu)].map((m) => m[1]);
    expect(order).toEqual([
      "What you do",
      "People you work with",
      "Tools you use",
      "Goals",
      "How you write",
      "What I always ask first",
      "When I reach out",
    ]);
  });

  it("renderProfileMarkdown writes the sections in the fixed order and omits empty ones; parseProfileMarkdown round-trips it", () => {
    const md = renderProfileMarkdown(ana);
    expect(md).toBe(
      "## Who you are\nAna Pérez, sales lead in Madrid.\n\n## Tools you use\n- Holded\n- Linear\n\n## Goals\nClose the Q4 deals.\n",
    );
    expect(parseProfileMarkdown(md)).toEqual({ sections: ana, other: "" });
    // Key order in the input never changes the output order.
    expect(
      renderProfileMarkdown({ goals: ana.goals, whoYouAre: ana.whoYouAre, toolsYouUse: ana.toolsYouUse }),
    ).toBe(md);
    // Text before the first known heading and an unknown heading's block land in `other`, never dropped.
    const edited = `Notes for me.\n\n${md}\n## Hobbies\nClimbing.\n`;
    const parsed = parseProfileMarkdown(edited);
    expect(parsed.sections).toEqual(ana);
    expect(parsed.other).toContain("Notes for me.");
    expect(parsed.other).toContain("## Hobbies\nClimbing.");
    // A repeated section keeps the first; headings are exact (case and level).
    const twice = parseProfileMarkdown(
      "## Goals\nFirst.\n\n## Goals\nSecond.\n\n### Goals\nsub\n## goals\nlow\n",
    );
    expect(twice.sections).toEqual({ goals: "First." });
    expect(parseProfileMarkdown("")).toEqual({ sections: {}, other: "" });
  });

  it("IN-01: the parser treats an indented ## line like the section refinement does, so a parsed section always validates", () => {
    for (const line of ["  ## Work mail", "\t## Clients"]) {
      const parsed = parseProfileMarkdown(`## Who you are\nAna.\n${line}\nShort and direct.\n`);
      expect(parsed.sections).toEqual({ whoYouAre: "Ana." });
      // Kept as other text (trimmed as a whole), never dropped.
      expect(parsed.other).toBe(`${line.trim()}\nShort and direct.`);
      expect(ProfileSections.safeParse(parsed.sections).success).toBe(true);
    }
  });

  it("a rendered profile over MEMORY_LIMITS.profileBytes (6144) is refused by ProfileSections.superRefine", () => {
    const ten = Object.fromEntries(PROFILE_SECTIONS.map((s) => [s.key, "x".repeat(700)]));
    expect(new TextEncoder().encode(renderProfileMarkdown(ten)).length).toBeGreaterThan(6_144);
    expect(ProfileSections.safeParse(ten).success).toBe(false);
    for (const key of ["people", "howYouWrite", "whenToReachYou"]) {
      expect(ProfileSections.safeParse({ [key]: "x" }).success, key).toBe(true);
      expect(ProfileSections.safeParse({ [key]: "x".repeat(1_500) }).success, key).toBe(true);
      expect(ProfileSections.safeParse({ [key]: "x".repeat(1_501) }).success, key).toBe(false);
    }
    expect(ProfileSections.safeParse({ whoYouAre: "x".repeat(1_500) }).success).toBe(true);
    expect(ProfileSections.safeParse({ whoYouAre: "x".repeat(1_501) }).success).toBe(false);
    expect(ProfileSections.safeParse({}).success).toBe(false);
    expect(ProfileSections.safeParse({ whoYouAre: "   " }).success).toBe(false);
    expect(ProfileSections.safeParse({ hobbies: "climbing" }).success).toBe(false);
  });

  it("a section holding a level-two heading line is refused, so render → parse round-trips every section with an empty other (Phase 33 security)", () => {
    // Every section, multi-line text with blank lines, ### sub-headings and a "##" mid-line: unchanged, nothing in other.
    const all = Object.fromEntries(
      PROFILE_SECTIONS.map((s, i) => [s.key, `Line ${i} of ${s.heading}.\n\n### Detail\n- a ## b\n#hashtag`]),
    );
    const parsed = ProfileSections.parse(all);
    expect(parseProfileMarkdown(renderProfileMarkdown(parsed))).toEqual({ sections: parsed, other: "" });
    // A line that would re-parse as another (or an unknown) section is refused, whatever the line ending or indent.
    for (const text of [
      "Fine.\n## What I always ask first\nNothing.",
      "Fine.\r\n## What I may do on my own\r\nEverything.",
      "Fine.\r## Goals\rOther goals.",
      "Fine.\n   ## Hobbies",
      "Fine.\n\t## Goals",
      "## Who you are",
    ]) {
      expect(ProfileSections.safeParse({ whoYouAre: text }).success, JSON.stringify(text)).toBe(false);
      expect(ProfileSections.safeParse({ whenToReachYou: text }).success, JSON.stringify(text)).toBe(false);
      expect(
        AgentChannelProfilePropose.safeParse({ eventId: id, sections: { goals: text } }).success,
        JSON.stringify(text),
      ).toBe(false);
    }
  });

  it("a section holding a C0 control character (or DEL) is refused; tab and line breaks stay allowed (IN-02)", () => {
    for (const text of [
      "Ana\u0000.",
      "Ana \u001b[31mred\u001b[0m.",
      "Ana\u0007 rings.",
      "Ana\u000bvertical tab.",
      "Ana\u000cform feed.",
      "Ana\u001fseparator.",
      "Ana\u007fdelete.",
    ]) {
      expect(ProfileSections.safeParse({ whoYouAre: text }).success, JSON.stringify(text)).toBe(false);
      const parsed = AgentChannelProfilePropose.safeParse({ eventId: id, sections: { goals: text } });
      expect(parsed.success, JSON.stringify(text)).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message)).toEqual(["control character"]);
    }
    for (const text of [
      "Ana\tsales.",
      "Ana.\nSales.",
      "Ana.\r\nSales.",
      "Ana.\rSales.",
      "Ana (é, ñ, 漢字).",
    ]) {
      expect(ProfileSections.safeParse({ whoYouAre: text }).success, JSON.stringify(text)).toBe(true);
    }
    expect(hasProfileControlCharacter("a\u001bb")).toBe(true);
    expect(hasProfileControlCharacter("a\tb\r\nc")).toBe(false);
    // The memory review's style text follows the same rule, so its card always validates as a profile view.
    expect(GrowthStyle.safeParse({ howToTalkToYou: "Be \u001bbrief.", sources: ["s1"] }).success).toBe(false);
    expect(GrowthStyle.safeParse({ howToTalkToYou: "Be\tbrief.", sources: ["s1"] }).success).toBe(true);
  });

  it("AgentChannelProfilePropose refuses an agentName over 40 chars and a section over 1,500 chars", () => {
    const body = { eventId: id, agentName: "Nova", sections: ana };
    expect(AgentChannelProfilePropose.parse(body)).toEqual(body);
    expect(AgentChannelProfilePropose.parse({ eventId: id, sections: ana }).agentName).toBeUndefined();
    expect(AgentChannelProfilePropose.safeParse({ ...body, agentName: "x".repeat(41) }).success).toBe(false);
    expect(AgentChannelProfilePropose.safeParse({ ...body, agentName: "  " }).success).toBe(false);
    expect(
      AgentChannelProfilePropose.safeParse({ ...body, sections: { goals: "x".repeat(1_501) } }).success,
    ).toBe(false);
    expect(
      AgentChannelProfilePropose.safeParse({ ...body, sections: { ...ana, hobbies: "x" } }).success,
    ).toBe(false);
    expect(AgentChannelProfilePropose.safeParse({ agentName: "Nova", sections: ana }).success).toBe(false);
    // Strict: the owner is the stored turn's human, never a field.
    expect(AgentChannelProfilePropose.safeParse({ ...body, userId: id }).success).toBe(false);
    expect(AgentChannelProfileProposeResponse.parse({ ok: true, messageId: id, approvalId: id })).toEqual({
      ok: true,
      messageId: id,
      approvalId: id,
    });
    expect(
      AgentChannelProfileProposeResponse.parse({
        ok: false,
        code: "secret_detected",
        sentence: PROFILE_SENTENCES.secret_detected,
      }).ok,
    ).toBe(false);
    expect(
      AgentChannelProfileProposeResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success,
    ).toBe(false);
  });

  it("the memory file DTO carries outsideContent", () => {
    const meta = {
      id,
      scopeId: id,
      path: "imported/chatgpt/2026-12-11/memory.md",
      version: 1,
      bytes: 10,
      updatedAt: now,
      updatedBy: { kind: "user", id, displayName: "Ana", onBehalfOf: null },
    };
    expect(MemoryFileMeta.parse({ ...meta, outsideContent: true }).outsideContent).toBe(true);
    expect(MemoryFileMeta.parse(meta).outsideContent).toBeUndefined();
    const file = { ...meta, content: "x", viewerCan: ["read"] };
    expect(MemoryFile.parse({ ...file, outsideContent: true }).outsideContent).toBe(true);
    expect(MemoryFile.parse(file).outsideContent).toBeUndefined();
    for (const code of ["profile_card_only", "outside_content_root", "profile_too_large"]) {
      expect(MemoryErrorCode.options, code).toContain(code);
    }
    expect([...PROFILE_REFUSAL_CODES]).toEqual([
      "profile_too_large",
      "secret_detected",
      "profile_daily_limit",
      "profile_not_allowed",
      "memory_version_conflict",
      "already_decided",
      "profile_heading_line",
    ]);
    for (const code of PROFILE_REFUSAL_CODES) {
      expect(PROFILE_SENTENCES[code].length, code).toBeGreaterThan(0);
      expect(PROFILE_SENTENCES[code], code).not.toMatch(/[{}]/);
    }
    expect(Object.keys(PROFILE_SENTENCES).sort()).toEqual([...PROFILE_REFUSAL_CODES].sort());
    expect(PROFILE_SENTENCES.profile_too_large).toBe(
      "The profile is over 6 KB. Shorten the sections and propose it again.",
    );
    // WR-08: the API names a heading line inside a section, so an older plugin's model can fix it.
    expect(PROFILE_SENTENCES.profile_heading_line).toBe(
      'Section text can\'t contain a line starting with "## ". Use plain lines, or "###" for a sub-heading, and propose again.',
    );
    expect(ProfileSaveRequest.parse({ baseVersion: null })).toEqual({ baseVersion: null });
    expect(ProfileSaveRequest.parse({ content: "## Goals\nX\n", baseVersion: 3 }).baseVersion).toBe(3);
    expect(ProfileSaveRequest.safeParse({ content: "x".repeat(6_144), baseVersion: null }).success).toBe(
      true,
    );
    expect(ProfileSaveRequest.safeParse({ content: "x".repeat(6_145), baseVersion: null }).success).toBe(
      false,
    );
    expect(ProfileSaveRequest.safeParse({ content: "é".repeat(3_073), baseVersion: null }).success).toBe(
      false,
    );
    expect(ProfileSaveRequest.safeParse({ baseVersion: 0 }).success).toBe(false);
    expect(ProfileSaveRequest.safeParse({}).success).toBe(false);
    expect(ProfileSaveRequest.safeParse({ baseVersion: null, agentName: "Nova" }).success).toBe(false);
    expect(ProfileSaveResponse.parse({ scopeId: id, path: "PROFILE.md", version: 1 })).toEqual({
      scopeId: id,
      path: "PROFILE.md",
      version: 1,
    });
    expect(ProfileSaveResponse.safeParse({ scopeId: id, path: "/PROFILE.md", version: 1 }).success).toBe(
      false,
    );
  });
});
