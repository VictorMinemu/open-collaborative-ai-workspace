import type { SearchSettingsView } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SearchSettings } from "./search-settings";

const view: SearchSettingsView = {
  meaning: {
    state: "working",
    embeddingsModel: "intfloat/multilingual-e5-small",
    rerankerModel: "my-reranker",
  },
  corpora: [{ id: "messages", words: 48210, meaning: { indexed: 48190, total: 48210 } }],
  backfill: null,
  rateLimitPerMinute: 30,
};

function render(change: Partial<SearchSettingsView> = {}) {
  return renderToStaticMarkup(<SearchSettings view={{ ...view, ...change }} onReindex={() => {}} />);
}

it("renders the current meaning status and both configured model IDs", () => {
  const html = render();
  expect(html).toContain('data-state="working"');
  expect(html).toContain("Working");
  expect(html).toContain("intfloat/multilingual-e5-small");
  expect(html).toContain("my-reranker");
  expect(html).not.toContain("search-setup-link");
});

it("points at installation only when not set up and disables Reindex with a reason", () => {
  const html = render({ meaning: { state: "not_set_up" } });
  expect(html).toContain('data-testid="search-setup-link"');
  expect(html).toContain("docs/INSTALL.md");
  expect(html).toContain("Not set up");
  expect(html).not.toContain("Working");
  expect(html).not.toContain("48,190");
  expect(html).toContain("Set up meaning search first.");
  expect(buttons.get("search-reindex")?.disabled).toBe(true);
});

it("announces an unreachable service with its timestamp and leaves the models visible", () => {
  const html = render({ meaning: { ...view.meaning, state: "unreachable", since: "2026-12-10T17:21:14Z" } });
  expect(html).toContain('role="status"');
  expect(html).toContain("Can&#x27;t reach the service");
  expect(html).toContain("2026-12-10T17:21:14Z");
  expect(html).toContain("my-reranker");
  expect(html).not.toContain("Working");
  expect(html).not.toContain("search-setup-link");
});

it("keeps the beginning, end, and full accessible text of long model IDs", () => {
  const id = `model-start/${"a".repeat(100)}/end`;
  const html = render({ meaning: { state: "working", embeddingsModel: id } });
  expect(html).toContain(`title="${id}"`);
  expect(html).toMatch(/model-start\/a+…a+\/end/);
});

it("names the corpus counts and exposes read-only limits", () => {
  const html = render();
  expect(html).toContain("<caption");
  expect(html).toContain('data-corpus="messages"');
  expect(html).toContain("48,210");
  expect(html).toContain("48,190 of 48,210");
  expect(html).toContain("Each person can search 30 times a minute");
  expect(html).not.toContain("search-backfill");
});
it("hides stale indexing when unconfigured and pauses it during an outage", () => {
  const backfill = { done: 6, total: 7, paused: false };
  const off = render({ meaning: { state: "not_set_up" }, backfill });
  expect(off).not.toContain("search-backfill");
  expect(off).toContain("Set up meaning search first.");
  const offline = render({ meaning: { ...view.meaning, state: "unreachable" }, backfill });
  expect(offline).toContain('aria-valuetext="6 of 7 items"');
  expect(offline).toContain("Paused:");
  expect(offline).not.toContain("Search keeps working while it runs.");
});
it("reports indexing only while incomplete, including pauses", () => {
  const backfill = { done: 2, total: 4, paused: false };
  const html = render({ backfill });
  expect(html).toContain('role="progressbar"');
  expect(html).toContain('aria-valuetext="2 of 4 items"');
  expect(html).toContain("2 of 4 indexed");
  expect(html).toContain("(50%)");
  expect(html).toContain("A reindex is already running.");
  expect(buttons.get("search-reindex")?.disabled).toBe(true);
  expect(render({ backfill: { ...backfill, paused: true } })).toContain("Paused:");
  expect(render({ backfill: { ...backfill, done: 4 } })).not.toContain("search-backfill");
  expect(buttons.get("search-reindex")?.disabled).toBe(false);
});

// Inline the portal to exercise the real trigger, cancel and confirm callbacks in node.
const buttons = vi.hoisted(
  () => new Map<string, { onClick?: () => void; disabled?: boolean; ref?: unknown }>(),
);
const focus = vi.hoisted(() => ({ initial: undefined as unknown }));
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/ui/dialog")>();
  const pass = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    ...real,
    Dialog: pass,
    DialogTitle: pass,
    DialogDescription: pass,
    DialogContent: ({ children, initialFocus }: { children: ReactNode; initialFocus: unknown }) => {
      focus.initial = initialFocus;
      return <div role="dialog">{children}</div>;
    },
    DialogTrigger: ({ render }: { render: ReactElement }) => render,
    DialogClose: ({ render }: { render: ReactElement }) => render,
  };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/ui/button")>();
  return {
    ...real,
    Button: (props: Parameters<typeof real.Button>[0]) => {
      const key = (props as Record<string, unknown>)["data-testid"] ?? props.children;
      buttons.set(String(key), props as { onClick?: () => void; disabled?: boolean; ref?: unknown });
      return <real.Button {...props} />;
    },
  };
});
it("confirms the total, focuses Keep current index and calls reindex only on confirm", () => {
  const start = vi.fn();
  const html = renderToStaticMarkup(<SearchSettings view={view} onReindex={start} />);
  expect(html).toContain("Reindex meaning search?");
  expect(html).toContain("48,210 messages, cards, files and memory files");
  expect(focus.initial).toBeDefined();
  expect(focus.initial).toBe(buttons.get("Keep current index")?.ref);
  buttons.get("search-reindex")?.onClick?.();
  buttons.get("Keep current index")?.onClick?.();
  expect(start).not.toHaveBeenCalled();
  buttons.get("search-reindex-confirm")?.onClick?.();
  expect(start).toHaveBeenCalledOnce();
});
