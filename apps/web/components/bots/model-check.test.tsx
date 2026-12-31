import { catalogEntry, type ListedModel, type ModelCheck, type ModelProvider } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { checkSummary, modelRows } from "./model-check";
import { AllowedModels } from "./provider-bits";

/** Settings › Models with what the daily check found (ADR-0187): new, leaving and gone models, and why a check failed. */

const NOW = Date.parse("2027-03-10T12:00:00.000Z");

const listed = (id: string, over: Partial<ListedModel> = {}): ListedModel => ({
  id,
  label: id,
  status: "active",
  releasedAt: "2027-01-01T00:00:00.000Z",
  retiresAt: null,
  missing: false,
  isNew: false,
  images: true,
  ...over,
});

const check = (over: Partial<ModelCheck> = {}): ModelCheck => ({
  provider: "openai",
  lastOkAt: "2027-03-10T09:00:00.000Z",
  lastTryAt: "2027-03-10T09:00:00.000Z",
  error: null,
  autoAdd: true,
  models: [],
  ...over,
});

const entry = {
  models: [
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "Best for most work", preselected: true },
    { id: "gpt-5", label: "GPT-5", hint: "Older", preselected: true },
  ],
};

describe("modelRows", () => {
  it("without a check it shows what the build knows, and what was added by hand", () => {
    const { shown, more } = modelRows(entry, ["gpt-6.2-sol", "my-model"], null);
    expect(shown.map((m) => [m.id, m.allowed, m.custom])).toEqual([
      ["gpt-6.2-sol", true, false],
      ["gpt-5", false, false],
      ["my-model", true, true],
    ]);
    expect(more).toEqual([]);
  });

  it("puts the new models first, by the provider's name, and the rest it has behind one tap, newest first", () => {
    const { shown, more } = modelRows(
      entry,
      ["gpt-6.2-sol", "gpt-7-sol"],
      check({
        models: [
          listed("gpt-6.2-sol"),
          listed("gpt-6-nova", { releasedAt: "2026-06-01T00:00:00.000Z" }),
          listed("gpt-7-luna", { releasedAt: "2027-03-01T00:00:00.000Z" }),
          listed("gpt-7-sol", { label: "GPT-7 Sol", isNew: true }),
        ],
      }),
    );
    expect(shown.map((m) => [m.id, m.label, m.isNew])).toEqual([
      ["gpt-7-sol", "GPT-7 Sol", true],
      ["gpt-6.2-sol", "gpt-6.2-sol", false],
    ]);
    expect(more.map((m) => m.id)).toEqual(["gpt-7-luna", "gpt-6-nova"]);
  });

  it("keeps an allowed model that is leaving or gone, with the reason, and never offers one that nobody uses", () => {
    const models = [
      listed("gpt-6.2-sol", { retiresAt: "2027-06-15T12:00:00.000Z", status: "deprecated" }),
      listed("gpt-5", { missing: true }),
      listed("gpt-4.1", { status: "retired" }),
      listed("gpt-6-nova", { missing: true }),
    ];
    const { shown, more } = modelRows(entry, ["gpt-6.2-sol", "gpt-5", "gpt-4.1"], check({ models }));
    expect(shown.map((m) => [m.id, m.warning])).toEqual([
      ["gpt-6.2-sol", "Leaves on Jun 15, 2027"],
      ["gpt-5", "No longer in the provider's list"],
      ["gpt-4.1", "Retired by its provider"],
    ]);
    expect(more).toEqual([]);
  });

  it("says so when a model doesn't read images", () => {
    const { more } = modelRows(entry, [], check({ models: [listed("gpt-7-text", { images: false })] }));
    expect(more[0]?.hint).toBe("Doesn't read images");
  });
});

describe("checkSummary", () => {
  it("says when it was checked, and that a failed check lost nothing", () => {
    expect(checkSummary(check(), NOW)).toBe("Checked every day. Last time 3 hours ago.");
    expect(checkSummary(check({ error: "unreachable" }), NOW)).toBe(
      "Couldn't check for new models: the provider didn't answer. This is the list of 3 hours ago.",
    );
    expect(checkSummary(check({ error: "refused", lastOkAt: null }), NOW)).toBe(
      "Couldn't check for new models: the provider refused the key.",
    );
    expect(checkSummary(check({ lastOkAt: null, lastTryAt: null }), NOW)).toBe(
      "New models are checked every day.",
    );
    expect(checkSummary(check({ lastTryAt: "2027-03-10T11:59:00.000Z" }), NOW)).toBe(
      "Checking for new models…",
    );
  });
});

describe("AllowedModels", () => {
  const provider = (kind: ModelProvider["provider"], allowedModels: string[]) =>
    ({ provider: kind, allowedModels, enabled: true }) as ModelProvider;
  const render = (
    kind: ModelProvider["provider"],
    allowed: string[],
    of: ModelCheck | null,
    more = false,
  ) => {
    const known = catalogEntry(kind);
    if (!known) throw new Error("no such provider");
    return renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AllowedModels
          entry={known}
          provider={provider(kind, allowed)}
          check={of}
          onChange={() => {}}
          customPlaceholder="id"
          initialMore={more}
        />
      </QueryClientProvider>,
    );
  };

  it("on a key it marks the new model and says it is billed to the organization", () => {
    const html = render(
      "openai",
      ["gpt-7-sol"],
      check({ models: [listed("gpt-7-sol", { isNew: true }), listed("gpt-7-luna")] }),
    );
    expect(html).toContain('data-testid="new-gpt-7-sol"');
    expect(html).toContain("billed to your organization");
    expect(html).toContain("1 more available");
    expect(html).not.toContain('data-testid="allow-gpt-7-luna"');
  });

  it("on a plan nothing says billed, and a provider that is not checked keeps the old list", () => {
    const plan = render("openai-codex", ["gpt-7-sol"], check({ provider: "openai-codex" }));
    expect(plan).toContain('data-testid="check-models-openai-codex"');
    expect(plan).not.toContain("billed");
    const byHand = render("openai-compatible", ["llama"], null);
    expect(byHand).not.toContain('data-testid="model-check"');
    expect(byHand).toContain("llama");
  });

  it("offers a filter once the rest is long", () => {
    const many = Array.from({ length: 13 }, (_, i) => listed(`lab/model-${i}`));
    expect(render("openrouter", [], check({ provider: "openrouter", models: many }), true)).toContain(
      'aria-label="Find a model"',
    );
    expect(
      render("openrouter", [], check({ provider: "openrouter", models: many.slice(0, 3) }), true),
    ).not.toContain('aria-label="Find a model"');
  });
});
