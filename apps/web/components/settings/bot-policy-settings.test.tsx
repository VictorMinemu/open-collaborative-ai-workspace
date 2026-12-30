import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BotPolicyView, DEFAULT_BOT_POLICY } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CONVERSATION_SWITCHES,
  PolicyForm,
  TASK_FIELDS,
  taskLimitError,
  toDraft,
  toPolicyBody,
} from "./bot-policy-settings";

/**
 * Settings › Bot policy › Long tasks (07.17.1.1.2-04, D-04, PD-20): the "Long tasks" capability row with its personal
 * sub-switch, and the three limits saved as a partial `tasks` in the existing Save. The API stores, audits and enforces
 * them; the page only refuses what the API would refuse before sending. Static markup in node plus the pure helpers.
 */

function policy(over: Partial<BotPolicyView> = {}): BotPolicyView {
  return {
    ...structuredClone(DEFAULT_BOT_POLICY),
    updatedAt: null,
    availableSearchProviders: ["duckduckgo"],
    registryList: { state: "never", lastOkAt: null },
    ...over,
  };
}

function render(
  view: BotPolicyView,
  initial?: Partial<BotPolicyView["tasks"]>,
  initialConversations?: Partial<BotPolicyView["conversations"]>,
): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <PolicyForm policy={view} initialTasks={initial} initialConversations={initialConversations} />
    </QueryClientProvider>,
  );
}

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

/** The `<label>` naming an input, by the input's `id`. */
const labelFor = (html: string, inputTag: string) => {
  const id = inputTag.match(/\sid="([^"]+)"/)?.[1];
  if (!id) return null;
  const m = html.match(
    new RegExp(`<label[^>]*for="${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>([^<]*)</label>`),
  );
  return m?.[1] ?? null;
};

const ROW = (name: string) => `data-testid="policy-row-${name}"`;

describe("the Long tasks capability row", () => {
  it("lists Long tasks after the existing rows, which keep their order and test ids", () => {
    const html = render(policy());
    const order = ["internet", "memory", "dateTime", "replyModeAll", "longTasks"].map((n) =>
      html.indexOf(ROW(n)),
    );
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('data-testid="policy-replyModeAll-personal-na"');
    const row = html.slice(order[4], html.indexOf("</li>", order[4]));
    expect(text(row)).toContain("Long tasks");
    expect(text(row)).toContain("Bots keep working on long requests by themselves, within the limits below");
  });

  it("has accessible organization-wide and personal switches, both on by default", () => {
    const html = render(policy());
    const orgWide = tagsOf(html, "policy-longTasks-orgWide")[0] ?? "";
    const personal = tagsOf(html, "policy-longTasks-personal")[0] ?? "";
    expect(orgWide).toContain('aria-label="Long tasks: all bots"');
    expect(personal).toContain('aria-label="Long tasks: personal bots"');
    expect(orgWide).toContain('aria-checked="true"');
    expect(personal).toContain('aria-checked="true"');
  });

  it("the personal switch follows the organization's: off and disabled while all bots are off", () => {
    const html = render(
      policy({
        capabilities: { ...DEFAULT_BOT_POLICY.capabilities, longTasks: { orgWide: false, personal: true } },
      }),
    );
    const personal = tagsOf(html, "policy-longTasks-personal")[0] ?? "";
    expect(personal).toContain('aria-checked="false"');
    expect(personal).toContain('aria-disabled="true"');
  });
});

describe("the Long tasks limits", () => {
  it("shows the three fields with the defaults, each label tied to its input", () => {
    const html = render(policy());
    const fields = [
      ["policy-task-max-turns", "Turns per task", "40", "1", "200"],
      ["policy-task-max-hours", "Hours per task", "8", "1", "24"],
      ["policy-task-max-running", "Tasks running at once", "10", "0", "100"],
    ] as const;
    for (const [id, label, value, min, max] of fields) {
      const input = tagsOf(html, id)[0] ?? "";
      expect(input, id).toContain(`value="${value}"`);
      expect(input, id).toContain('type="number"');
      expect(input, id).toContain(`min="${min}"`);
      expect(input, id).toContain(`max="${max}"`);
      expect(labelFor(html, input), id).toBe(label);
    }
    expect(text(html)).toContain("At 0 no new task starts; running ones go on");
    expect(TASK_FIELDS.map((f) => f.testId)).toEqual(fields.map((f) => f[0]));
  });

  it("sits in its own section right after the capabilities and before web search", () => {
    const html = render(policy());
    const section = html.indexOf(">Long tasks</h2>");
    expect(section).toBeGreaterThan(html.indexOf(ROW("longTasks")));
    expect(section).toBeGreaterThan(html.indexOf(">Capabilities</h2>"));
    expect(section).toBeLessThan(html.indexOf(">Web search</h2>"));
  });

  it.each([
    [1, 1, 200, null],
    [200, 1, 200, null],
    [0, 0, 100, null],
    [201, 1, 200, "Enter a whole number from 1 to 200."],
    [0, 1, 24, "Enter a whole number from 1 to 24."],
    [25, 1, 24, "Enter a whole number from 1 to 24."],
    [1.5, 1, 200, "Enter a whole number from 1 to 200."],
    [-1, 0, 100, "Enter a whole number from 0 to 100."],
    [Number.NaN, 0, 100, "Enter a whole number from 0 to 100."],
  ])("taskLimitError(%s, %s, %s)", (value, min, max, error) => {
    expect(taskLimitError(value, min, max)).toBe(error);
  });

  it("201 turns shows the error inline and turns Save off", () => {
    const html = render(policy(), { maxTurns: 201 });
    const input = tagsOf(html, "policy-task-max-turns")[0] ?? "";
    expect(input).toContain('aria-invalid="true"');
    expect(text(html)).toContain("Enter a whole number from 1 to 200.");
    expect(tagsOf(html, "bot-policy-save")[0]).toMatch(/\sdisabled=""/);
  });

  it("0 tasks running at once is accepted, with its hint, and Save stays on", () => {
    const html = render(policy(), { maxRunning: 0 });
    expect(tagsOf(html, "policy-task-max-running")[0]).toContain('aria-invalid="false"');
    expect(text(html)).toContain("At 0 no new task starts; running ones go on");
    expect(text(html)).not.toContain("Enter a whole number");
    expect(tagsOf(html, "bot-policy-save")[0]).not.toMatch(/\sdisabled=""/);
  });

  it("Save sends only what changed: one limit becomes { tasks: { maxTurns: 12 } }", () => {
    const saved = toDraft(policy());
    const draft = { ...saved, tasks: { ...saved.tasks, maxTurns: 12 } };
    expect(toPolicyBody(draft, saved, false)).toEqual({ tasks: { maxTurns: 12 } });
    const both = {
      ...draft,
      capabilities: { ...draft.capabilities, longTasks: { orgWide: false, personal: true } },
    };
    expect(toPolicyBody(both, saved, false)).toEqual({
      capabilities: { longTasks: { orgWide: false, personal: true } },
      tasks: { maxTurns: 12 },
    });
    expect(toPolicyBody(saved, saved, false)).toEqual({});
    // Allowing every model again sends the empty list, as before.
    const restricted = { ...saved, personalAllowedModels: ["mock/mock-1"] };
    expect(toPolicyBody(restricted, restricted, false)).toEqual({ personalAllowedModels: [] });
    // The form's Save sends exactly that body.
    const source = readFileSync(join(__dirname, "bot-policy-settings.tsx"), "utf8");
    expect(source).toContain("save.mutateAsync(toPolicyBody(draft, saved, restrictModels))");
  });
});

describe("the Conversations section (quick 261113-id6)", () => {
  it("sits after Long tasks and before web search", () => {
    const html = render(policy());
    const section = html.indexOf(">Conversations</h2>");
    expect(section).toBeGreaterThan(html.indexOf(">Long tasks</h2>"));
    expect(section).toBeLessThan(html.indexOf(">Web search</h2>"));
  });

  it("shows three labelled switches with their hints and the defaults (strict and identifiers off, fresh session on)", () => {
    const html = render(policy());
    const switches = [
      ["policy-conversations-strictSummaries", "Strict summaries", "false"],
      ["policy-conversations-keepIdentifiers", "Keep exact identifiers in summaries", "false"],
      ["policy-conversations-freshSessionOnFailure", "Start a fresh session when a summary fails", "true"],
    ] as const;
    for (const [id, label, checked] of switches) {
      const tag = tagsOf(html, id)[0] ?? "";
      expect(tag, id).toContain(`aria-label="${label}"`);
      expect(tag, id).toContain(`aria-checked="${checked}"`);
      expect(text(html)).toContain(label);
    }
    expect(CONVERSATION_SWITCHES.map((s) => `policy-conversations-${s.key}`)).toEqual(
      switches.map((s) => s[0]),
    );
    expect(text(html)).toContain(
      "Refuses a summary that drops required facts. A long conversation can then get stuck.",
    );
    expect(text(html)).toContain("The bot keeps the recent messages of the chat.");
  });

  it("an admin's saved choice shows checked", () => {
    const html = render(
      policy({
        conversations: {
          strictSummaries: true,
          keepIdentifiers: true,
          keepRecentTokens: 8_000,
          freshSessionOnFailure: false,
        },
      }),
    );
    expect(tagsOf(html, "policy-conversations-strictSummaries")[0]).toContain('aria-checked="true"');
    expect(tagsOf(html, "policy-conversations-keepIdentifiers")[0]).toContain('aria-checked="true"');
    expect(tagsOf(html, "policy-conversations-freshSessionOnFailure")[0]).toContain('aria-checked="false"');
    expect(tagsOf(html, "policy-conversations-keep-recent-tokens")[0]).toContain('value="8000"');
  });

  it("the recent history field is a labelled number from 2000 to 100000, 44 px tall on phones", () => {
    const html = render(policy());
    const input = tagsOf(html, "policy-conversations-keep-recent-tokens")[0] ?? "";
    expect(input).toContain('value="20000"');
    expect(input).toContain('min="2000"');
    expect(input).toContain('max="100000"');
    expect(input).toContain("h-11");
    expect(labelFor(html, input)).toBe("Recent history kept");
    expect(text(html)).toContain("Tokens of the latest messages kept word for word");
  });

  it("an out-of-range history shows the error inline and turns Save off", () => {
    const html = render(policy(), undefined, { keepRecentTokens: 1_000 });
    const input = tagsOf(html, "policy-conversations-keep-recent-tokens")[0] ?? "";
    expect(input).toContain('aria-invalid="true"');
    expect(text(html)).toContain("Enter a whole number from 2000 to 100000.");
    expect(tagsOf(html, "bot-policy-save")[0]).toMatch(/\sdisabled=""/);
  });

  it("Save sends only the changed fields: { conversations: { strictSummaries: true } }", () => {
    const saved = toDraft(policy());
    const draft = { ...saved, conversations: { ...saved.conversations, strictSummaries: true } };
    expect(toPolicyBody(draft, saved, false)).toEqual({ conversations: { strictSummaries: true } });
    const more = { ...draft, conversations: { ...draft.conversations, keepRecentTokens: 8_000 } };
    expect(toPolicyBody(more, saved, false)).toEqual({
      conversations: { strictSummaries: true, keepRecentTokens: 8_000 },
    });
    expect(toPolicyBody(saved, saved, false)).toEqual({});
  });
});

describe("Web search settings", () => {
  it("links to Web search in place of the old provider radio and keeps the compatibility field in the draft", () => {
    const before = policy({ searchProvider: "searxng", availableSearchProviders: ["duckduckgo", "searxng"] });
    const html = render(before);
    expect(tagsOf(html, "policy-web-search-link")[0]).toContain('href="/settings/web-search"');
    expect(text(html)).toContain(
      "Bots with Internet search and read the web with the providers set in Web search.",
    );
    expect(html).not.toContain("policy-search-duckduckgo");
    expect(html).not.toContain("policy-search-searxng");
    expect(toDraft(before).searchProvider).toBe("searxng");
  });
});

it("does not send a stale Web search provider with a change to bot limits", () => {
  const saved = toDraft(policy({ searchProvider: "searxng" }));
  const edited = { ...saved, searchProvider: "duckduckgo" as const, maxPersonalBotsPerUser: 17 };
  expect(toPolicyBody(edited, saved, false)).toEqual({ maxPersonalBotsPerUser: 17 });
});

it("lets an admin turn Pulse on for the company, says what it means for people, and sends only that", () => {
  const saved = toDraft(policy({ pulseEnabled: false }));
  const html = render(policy({ pulseEnabled: false }));
  expect(tagsOf(html, "policy-pulse")[0]).toContain('aria-checked="false"');
  expect(text(html)).toContain("Each one can change it, pause it or turn it off for themselves.");
  expect(text(html)).toContain("does nothing until they answer");
  expect(tagsOf(render(policy({ pulseEnabled: true })), "policy-pulse")[0]).toContain('aria-checked="true"');
  expect(toPolicyBody({ ...saved, pulseEnabled: true }, saved, false)).toEqual({ pulseEnabled: true });
});

it("describes mini app limits and live approval checks without granting a capability", () => {
  const enabled = text(render(policy({ miniAppsAvailable: true })));
  expect(enabled).toContain("Mini apps");
  expect(enabled).toContain("1 draft");
  expect(enabled).toContain("10 reads");
  expect(enabled).toContain("3 changes");
  expect(enabled).toContain("Tool approvals");
  expect(text(render(policy({ miniAppsAvailable: false })))).toContain(
    "Separate viewer and object storage required",
  );
});

describe("the public list switch (07.41-12, R-02, D-04, D-05)", () => {
  const ID = "policy-member-registry-installs";
  const rowOf = (html: string) => {
    const at = html.indexOf('data-testid="policy-public-list"');
    return html.slice(at, html.indexOf("</li>", at));
  };

  it("sits in its own Connections section after Web search and before the personal bot limits", () => {
    const html = render(policy());
    const section = html.indexOf(">Connections</h2>");
    expect(section).toBeGreaterThan(html.indexOf(">Web search</h2>"));
    expect(section).toBeLessThan(html.indexOf(">Personal bot limits</h2>"));
    expect(html.indexOf('data-testid="policy-public-list"')).toBeGreaterThan(section);
  });

  it("reads plainly, with its helper, and is on by default", () => {
    const html = render(policy());
    const row = text(rowOf(html));
    expect(row).toContain("Members can add services from the public list");
    expect(row).toContain("When off, members ask an admin instead.");
    expect(row).not.toMatch(/\b(registry|MCP|OAuth|server|scope|tool|test)\b/i);
    const tag = tagsOf(html, ID)[0] ?? "";
    expect(tag).toContain('aria-label="Members can add services from the public list"');
    expect(tag).toContain('aria-checked="true"');
    expect(tag).not.toContain('aria-disabled="true"');
  });

  it("an admin's saved choice shows off", () => {
    const html = render(policy({ memberRegistryInstalls: false }));
    expect(tagsOf(html, ID)[0]).toContain('aria-checked="false"');
  });

  it.each([
    ["ok", new Date(Date.now() - 2 * 3_600_000).toISOString(), "Updated 2 hours ago"],
    ["never", null, "Not updated yet"],
    ["error", null, "Couldn't update: we'll try again within the hour"],
  ] as const)("the list line when it is %s", (state, lastOkAt, line) => {
    const html = render(policy({ registryList: { state, lastOkAt } }));
    expect(text(rowOf(html))).toContain(line);
    expect(tagsOf(html, ID)[0]).not.toContain('aria-disabled="true"');
  });

  it("off for this installation: the line says so, explains why, and the switch cannot be changed", () => {
    const html = render(policy({ registryList: { state: "off", lastOkAt: null } }));
    const row = text(rowOf(html));
    expect(row).toContain("Off for this installation");
    expect(row).toContain("The public list isn't available here.");
    const tag = tagsOf(html, ID)[0] ?? "";
    expect(tag).toContain('aria-disabled="true"');
    expect(tag).toMatch(/aria-describedby="[^"]+"/);
  });

  it("Save sends only the switch, and the list's state never enters the draft", () => {
    const saved = toDraft(policy({ registryList: { state: "ok", lastOkAt: "2026-12-22T10:00:00.000Z" } }));
    expect(saved).not.toHaveProperty("registryList");
    expect(saved.memberRegistryInstalls).toBe(true);
    expect(toPolicyBody({ ...saved, memberRegistryInstalls: false }, saved, false)).toEqual({
      memberRegistryInstalls: false,
    });
    expect(toPolicyBody(saved, saved, false)).toEqual({});
  });
});
