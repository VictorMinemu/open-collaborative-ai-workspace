import {
  EXPORT_PROMPT,
  IMPORT_SOURCES,
  type ImportListItem,
  type ImportListResponse,
  type ImportView,
  type MeResponse,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { importKeys, importQueryOptions, refetchIntervalFor } from "@/lib/import-queries";
import { queryKeys } from "@/lib/queries";
import { importPath } from "../model";
import { ImportRefused } from "./import-dropzone";
import { fileActionFor, ImportPage, refusalOf } from "./import-page";
import { SOURCE_ORDER } from "./import-sources";

/**
 * The Import page (07.26 D-14 … D-19, D-61; UI-SPEC § 4): rendered to static markup from a seeded query cache in node,
 * as the web project's component tests do. Buttons are recorded with their props (the `file-dialogs.test.tsx`
 * pattern), so a test runs what pressing one runs. Live typing, drag and drop and focus are the e2e's.
 */

type Recorded = Record<string, unknown> & { onClick?: () => unknown; disabled?: boolean };

const h = vi.hoisted(() => ({
  search: "",
  desktop: true,
  memory: "on" as "on" | "off" | "loading",
  buttons: new Map<string, Record<string, unknown> & { onClick?: () => unknown; disabled?: boolean }>(),
  replace: vi.fn(),
}));

/** The visible words of a node (a button's label without its icon). */
function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textOf((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: h.replace, prefetch: vi.fn() }),
  usePathname: () => "/agent/0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f/import",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useIsDesktop: () => h.desktop,
}));
vi.mock("@/components/shell/module-gate", () => ({ useModule: () => h.memory }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const key = (props as Record<string, unknown>)["data-testid"] ?? textOf(props.children).trim();
      h.buttons.set(String(key), props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const NOVA = { id: AGENT, name: "Nova" };
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const MiB = 1024 * 1024;

function view(over: Partial<ImportView> = {}): ImportView {
  return {
    id: id(1),
    agentId: AGENT,
    source: "chatgpt",
    status: "parsing",
    refusalCode: null,
    preview: null,
    itemCount: 0,
    fileCount: 0,
    chatId: null,
    createdAt: "2026-12-11T10:40:00.000Z",
    parsedAt: null,
    appliedAt: null,
    undoneAt: null,
    expiresAt: "2026-12-18T10:40:00.000Z",
    ...over,
  };
}

function row(n: number, over: Partial<ImportListItem> = {}): ImportListItem {
  return {
    id: id(n),
    source: "chatgpt",
    status: "applied",
    refusalCode: null,
    itemCount: 42,
    fileCount: 41,
    chatId: null,
    createdAt: `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`,
    appliedAt: `2026-12-${String(n).padStart(2, "0")}T10:05:00.000Z`,
    undoneAt: null,
    ...over,
  };
}

interface Seed {
  search?: string;
  list?: Partial<ImportListResponse>;
  one?: ImportView | { error: ApiRequestError };
}

function client(): QueryClient {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
}

function renderPage(seed: Seed = {}, node?: ReactNode): string {
  h.search = seed.search ?? "";
  const qc = client();
  qc.setQueryData(queryKeys.me, { user: { id: id(900) } } as unknown as MeResponse);
  qc.setQueryData<ImportListResponse>(importKeys.list(AGENT), {
    imports: [],
    maxUploadBytes: 64 * MiB,
    ...seed.list,
  });
  const one = seed.one;
  if (one && "error" in one) {
    const importId = new URLSearchParams(h.search).get("id") ?? "";
    qc.getQueryCache()
      .build(qc, { queryKey: importKeys.one(importId) })
      .setState({ status: "error", error: one.error, fetchStatus: "idle", data: undefined });
  } else if (one) {
    qc.setQueryData(importKeys.one(one.id), one);
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      {node ?? <ImportPage agent={NOVA} backHref={null} />}
    </QueryClientProvider>,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;
const decode = (s: string) =>
  s
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
/** The order the given `data-source` values appear in. */
const sourcesIn = (html: string) =>
  [...html.matchAll(/data-testid="import-source" data-source="([a-z]+)"/g)].map((m) => m[1]);

beforeEach(() => {
  h.buttons.clear();
  h.replace.mockClear();
  vi.mocked(api.post).mockReset();
  vi.mocked(api.get).mockReset();
  h.desktop = true;
  h.memory = "on";
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sources (§ 4.1, § 4.2)", () => {
  it("the band, the intro and four radio cards in § 4.2's order", () => {
    const html = renderPage();
    expect(html).toContain('data-page="import"');
    expect(html).toMatch(/<h1[^>]*>.*Import from another assistant.*<\/h1>/s);
    expect(decode(html)).toContain(
      "Bring what another assistant knows about you. You review everything before it's saved, and only you and Nova can see it.",
    );
    expect(sourcesIn(html)).toEqual(["idem", "chatgpt", "claude", "paste"]);
    expect([...SOURCE_ORDER].sort()).toEqual([...IMPORT_SOURCES].sort());
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain("Where are you coming from?");
    for (const [title, line] of [
      ["IDEM", "Its ZIP export"],
      ["ChatGPT", "Its data export (ZIP)"],
      ["Claude", "Its data export (ZIP)"],
      ["Another assistant", "Paste its answer"],
    ]) {
      expect(html).toContain(`>${title}</span>`);
      expect(html).toContain(`>${line}</span>`);
    }
    // Step 1 alone: no instructions yet, nothing checked.
    expect(html).not.toContain('data-testid="import-instructions"');
    expect(html).not.toMatch(/type="radio"[^>]*checked/);
  });
});

describe("step 2 per source (§ 4.3)", () => {
  it("ChatGPT steps with the memories note, the dropzone, the prompt and the paste field", () => {
    const html = renderPage({ search: "source=chatgpt" });
    expect(sourcesIn(html)).toHaveLength(4);
    expect(html).toMatch(/<input type="radio"[^>]*checked=""[^>]*value="chatgpt"/);
    expect(html).toContain('data-testid="import-instructions"');
    expect(html).toContain("Get your ChatGPT data");
    const text = decode(html);
    expect(text).toContain("Settings › Data controls › Export data");
    expect(text).toContain(
      "Open the email from OpenAI and download the ZIP. The link expires after 24 hours.",
    );
    expect(text).toContain("Drop the ZIP below.");
    expect(count(html.split('data-testid="import-instructions"')[1] ?? "", "<li>")).toBe(3);
    expect(text).toContain(
      "ChatGPT's export doesn't include the memories it saved about you. Also ask ChatGPT with the prompt below and paste its answer.",
    );
    expect(html).toContain('data-testid="import-dropzone"');
    expect(html).toContain('data-testid="export-prompt"');
    expect(html).toContain('data-testid="import-paste"');
  });

  it("Claude shows the also-paste link-button and no paste field yet", () => {
    const html = renderPage({ search: "source=claude" });
    expect(decode(html)).toContain("Settings › Privacy › Export data");
    expect(html).toContain("Also paste an answer from Claude");
    expect(html).toContain('data-testid="import-dropzone"');
    expect(html).not.toContain('data-testid="import-paste"');
    expect(html).not.toContain('data-testid="export-prompt"');
  });

  it("IDEM shows the skipped-files note", () => {
    const html = renderPage({ search: "source=idem" });
    expect(decode(html)).toContain(
      "IDEM's own system files are skipped. Your memory, topics, skills, jobs, loops and missions are read.",
    );
    expect(html).toContain('data-testid="import-dropzone"');
    expect(html).not.toContain('data-testid="import-paste"');
  });

  it("Another assistant shows the prompt and the paste field only", () => {
    const html = renderPage({ search: "source=paste" });
    expect(html).toContain("Get your data from another assistant");
    expect(html).toContain('data-testid="export-prompt"');
    expect(html).toContain('data-testid="import-paste"');
    expect(html).not.toContain('data-testid="import-dropzone"');
  });

  it("an unknown source is step 1", () => {
    const html = renderPage({ search: "source=gemini" });
    expect(html).not.toContain('data-testid="import-instructions"');
    expect(sourcesIn(html)).toHaveLength(4);
  });
});

describe("the export prompt (§ 4.4, D-16)", () => {
  it("English for an English browser, Spanish for a Spanish one", () => {
    const en = decode(renderPage({ search: "source=paste" }));
    expect(en).toContain(EXPORT_PROMPT.en);
    expect(en).not.toContain(EXPORT_PROMPT.es);

    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    const es = decode(renderPage({ search: "source=paste" }));
    expect(es).toContain(EXPORT_PROMPT.es);
    expect(es).not.toContain(EXPORT_PROMPT.en);
  });

  it("a segmented English / Español control and Copy prompt", () => {
    const html = renderPage({ search: "source=paste" });
    expect(html).toMatch(/data-testid="export-prompt-language"/);
    expect(html).toContain('aria-label="Prompt language"');
    expect(html).toContain(">English<");
    expect(html).toContain(">Español<");
    expect(html).toMatch(/data-testid="export-prompt-copy"[^>]*>.*Copy prompt/s);
    expect(html).toMatch(/data-testid="export-prompt"[^>]*>|aria-label="Export prompt"/);
    expect(html).toContain('aria-label="Export prompt"');
  });
});

describe("dropzone validation by size (§ 4.5, D-15)", () => {
  it("the hint reads the server's limit; the input accepts the four types", () => {
    const html = renderPage({ search: "source=chatgpt", list: { maxUploadBytes: 64 * MiB } });
    expect(html).toContain("ZIP, JSON, Markdown or text · up to 64 MB");
    expect(html).toMatch(/data-testid="import-file"/);
    expect(html).toContain('accept=".zip,.json,.md,.txt"');
    expect(renderPage({ search: "source=idem", list: { maxUploadBytes: 16 * MiB } })).toContain(
      "up to 16 MB",
    );
  });

  it("an over-limit file is refused before any request, with its sentence", () => {
    const action = fileActionFor(
      { name: "export.zip", size: 80 * MiB },
      {
        source: "chatgpt",
        maxBytes: 64 * MiB,
        online: true,
      },
    );
    expect(action).toEqual({
      kind: "refuse",
      refusal: {
        code: "too_large",
        ctx: { source: "chatgpt", size: 80 * MiB, limit: 64 * MiB, paste: false },
      },
    });
    if (action.kind !== "refuse") throw new Error("refused");
    const html = renderToStaticMarkup(<ImportRefused refusal={action.refusal} onAction={() => {}} />);
    expect(html).toContain('data-testid="import-refused"');
    expect(html).toContain('data-code="too_large"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("This file is 80 MB. Exports can be up to 64 MB.");
    expect(html).toContain("Choose another file");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("text files are pastes, archives upload, the rest and offline are refused", () => {
    const opts = { source: "chatgpt" as const, maxBytes: 64 * MiB, online: true };
    expect(fileActionFor({ name: "answer.md", size: 100 }, opts)).toEqual({ kind: "text" });
    expect(fileActionFor({ name: "export.zip", size: 100 }, opts)).toEqual({ kind: "upload" });
    expect(fileActionFor({ name: "a.exe", size: 100 }, opts)).toMatchObject({
      kind: "refuse",
      refusal: { code: "unknown_archive" },
    });
    expect(fileActionFor({ name: "export.zip", size: 100 }, { ...opts, online: false })).toMatchObject({
      kind: "refuse",
      refusal: { code: "offline" },
    });
    expect(fileActionFor({ name: "export.zip", size: 100 }, { ...opts, source: "paste" })).toMatchObject({
      kind: "refuse",
      refusal: { code: "unknown_archive" },
    });
    // Not loaded yet: the default limit.
    expect(
      fileActionFor({ name: "export.zip", size: 65 * MiB }, { ...opts, maxBytes: undefined }),
    ).toMatchObject({
      kind: "refuse",
      refusal: { code: "too_large", ctx: { limit: 64 * MiB } },
    });
  });

  it("no object storage: the dropzone is off with its sentence, the paste still works", () => {
    const html = renderPage({ search: "source=chatgpt", list: { maxUploadBytes: null } });
    expect(html).toMatch(/data-testid="import-dropzone" data-state="off"/);
    expect(decode(html)).toContain(
      "Uploading files isn't set up on this server. Paste the answer to the prompt instead.",
    );
    expect(html).toMatch(/data-testid="import-file"[^>]*disabled=""/);
    expect(html).toContain('data-testid="import-paste"');
    expect(
      fileActionFor({ name: "export.zip", size: 10 }, { source: "chatgpt", maxBytes: null, online: true }),
    ).toMatchObject({
      kind: "refuse",
      refusal: { code: "no_storage" },
    });
    expect(
      fileActionFor({ name: "a.txt", size: 10 }, { source: "chatgpt", maxBytes: null, online: true }),
    ).toEqual({
      kind: "text",
    });
  });

  it("an API refusal maps to its code, a network failure to offline, anything else to failed", () => {
    const ctx = { source: "chatgpt" as const };
    expect(refusalOf(new ApiRequestError(429, "daily_limit", "x"), ctx).code).toBe("daily_limit");
    expect(refusalOf(new ApiRequestError(409, "one_at_a_time", "x"), ctx).code).toBe("one_at_a_time");
    expect(refusalOf(new ApiRequestError(0, "network_error", "x"), ctx).code).toBe("offline");
    expect(refusalOf(new ApiRequestError(500, "internal", "x"), ctx).code).toBe("failed");
    expect(refusalOf(new Error("boom"), ctx).code).toBe("failed");
  });
});

describe("paste preview (§ 4.5)", () => {
  it("Preview is disabled for an empty field; the meter is hidden under 200 KB", () => {
    const html = renderPage({ search: "source=paste" });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="import-paste-preview"/);
    expect(h.buttons.get("import-paste-preview")?.disabled).toBe(true);
    expect(html).not.toContain('data-testid="import-paste-meter"');
    expect(html).toContain("Your old assistant");
    expect(html).toContain("Paste the whole answer here, including the END line.");
  });

  it("the meter shows from 200 KB and Preview is off above 256 KB", async () => {
    const { PasteAnswer } = await import("./import-dropzone");
    const at = (text: string) =>
      renderToStaticMarkup(<PasteAnswer value={text} onChange={() => {}} onPreview={() => {}} />);
    const near = at("x".repeat(210 * 1024));
    expect(near).toContain('data-testid="import-paste-meter"');
    expect(near).toContain("210 KB of 256 KB");
    expect(h.buttons.get("import-paste-preview")?.disabled).toBe(false);
    const amber = at("x".repeat(245 * 1024));
    expect(amber).toMatch(/text-amber-700[^"]*" data-testid="import-paste-meter"/);
    at("x".repeat(257 * 1024));
    expect(h.buttons.get("import-paste-preview")?.disabled).toBe(true);
  });
});

describe("uploading, reading, refused, expired (§ 4.6, § 4.7, § 4.8)", () => {
  it("uploading shows the progress and Cancel", () => {
    const v = view({ status: "uploading" });
    const html = renderPage({ search: `source=chatgpt&id=${v.id}`, one: v });
    expect(html).toContain('data-testid="import-progress"');
    expect(html).toMatch(/>Uploading [^<]+</);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="Upload progress"');
    expect(html).toContain('data-testid="import-cancel-upload"');
    expect(html).not.toContain('data-testid="import-source"');
  });

  it("parsing reads the source's export and says she can leave", () => {
    const v = view({ status: "parsing" });
    const html = decode(renderPage({ search: `id=${v.id}`, one: v }));
    expect(html).toContain("Reading your ChatGPT export…");
    expect(html).toContain("Large exports can take a minute. You can leave this page; it keeps going.");
    expect(html).not.toContain('data-testid="import-cancel-upload"');
    // A ChatGPT export takes the pasted memories while it is read (§ 4.3).
    expect(html).toContain('data-testid="import-paste"');
  });

  it("a failed import shows its refusal and Choose another file", () => {
    const v = view({ status: "failed", refusalCode: "zip_bomb" });
    const html = renderPage({ search: `source=chatgpt&id=${v.id}`, one: v });
    expect(html).toContain('data-testid="import-refused"');
    expect(html).toContain('data-code="zip_bomb"');
    expect(html).toContain(
      "This ZIP unpacks to more data than we can read safely. Upload the export just as you downloaded it.",
    );
    expect(html).toContain("Choose another file");
    h.buttons.get("Choose another file")?.onClick?.();
    expect(h.replace).toHaveBeenCalledWith(importPath(AGENT, { source: "chatgpt" }), { scroll: false });
  });

  it("a failed paste offers Edit the text", () => {
    const v = view({ source: "paste", status: "failed", refusalCode: "nothing_found" });
    const html = renderPage({ search: `source=paste&id=${v.id}`, one: v });
    expect(html).toContain(
      "We couldn&#x27;t find anything to import. Paste the whole answer, including the END line.",
    );
    expect(html).toContain("Edit the text");
  });

  it("an expired preview says so and starts again", () => {
    const v = view({ status: "expired" });
    const html = renderPage({ search: `id=${v.id}`, one: v });
    expect(html).toContain("This preview expired. Upload the export again.");
    expect(html).toContain("Start again");
  });
});

describe("Past imports (§ 4.14)", () => {
  it("rows newest first with their status, badges and actions", () => {
    const now = new Date();
    const recent = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const html = renderPage({
      list: {
        imports: [
          row(1, { status: "applied", createdAt: recent(3), appliedAt: recent(3) }),
          row(3, { status: "ready", source: "claude", createdAt: recent(1), appliedAt: null }),
          row(2, { status: "failed", source: "idem", createdAt: recent(2), appliedAt: null }),
          row(4, { status: "parsing", createdAt: recent(0.5), appliedAt: null }),
          row(5, { status: "undone", createdAt: recent(4), appliedAt: recent(4), undoneAt: recent(3.5) }),
          row(6, { status: "expired", source: "paste", createdAt: recent(5), appliedAt: null }),
          row(7, { status: "applied", createdAt: recent(40), appliedAt: recent(40) }),
        ],
      },
    });
    expect(html).toContain(">Past imports<");
    const statuses = [...html.matchAll(/data-testid="import-row" data-status="([a-z]+)"/g)].map((m) => m[1]);
    expect(statuses).toEqual(["parsing", "ready", "failed", "applied", "undone", "expired", "applied"]);
    for (const label of ["Reading…", "Ready to review", "Imported", "Undone", "Failed", "Expired"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain(">Review<");
    expect(html).toContain(">Details<");
    expect(count(html, ">Open<")).toBe(2);
    // Undo only within the 30 days.
    expect(count(html, 'data-testid="import-row-undo"')).toBe(1);
    expect(html).toContain("42 items");
  });

  it("none: no heading", () => {
    expect(renderPage()).not.toContain("Past imports");
  });
});

describe("steps in place on desktop and one per screen on phones (CD-3)", () => {
  it("phone: step 2 alone with the back link to the sources", () => {
    h.desktop = false;
    const html = renderPage({ search: "source=chatgpt" });
    expect(html).not.toContain('data-testid="import-source"');
    expect(html).toContain('data-testid="import-instructions"');
    expect(html).toMatch(/data-testid="agent-page-back"/);
    expect(html).toContain('aria-label="Back to sources"');
    expect(html).toContain(`href="${importPath(AGENT).replaceAll("&", "&amp;")}"`);
  });

  it("desktop: the cards stay and there is no back link", () => {
    const html = renderPage({ search: "source=chatgpt" });
    expect(html).toContain('data-testid="import-source"');
    expect(html).not.toContain('data-testid="agent-page-back"');
  });
});

describe("page states (§ 4.16)", () => {
  it("an unknown id is unavailable", () => {
    const missing = id(77);
    const html = renderPage({
      search: `id=${missing}`,
      one: { error: new ApiRequestError(404, "import_not_found", "Not found") },
    });
    expect(html).toContain('data-testid="import-unavailable"');
    expect(decode(html)).toContain("This import isn't available");
    expect(html).toContain("It may have expired, or it isn");
    expect(html).toContain("Back to import");
    // A malformed id never asks the API.
    expect(renderPage({ search: "id=not-an-id" })).toContain('data-testid="import-unavailable"');
    // Another agent's import is not this page's.
    const other = view({ agentId: id(55) });
    expect(renderPage({ search: `id=${other.id}`, one: other })).toContain(
      'data-testid="import-unavailable"',
    );
  });

  it("loading an import shows the skeleton card", () => {
    const html = renderPage({ search: `id=${id(9)}` });
    expect(html).toContain('data-testid="import-loading"');
    expect(html).toContain('aria-busy="true"');
  });

  it("memory off: Import needs memory and no source cards", () => {
    h.memory = "off";
    const html = renderPage();
    expect(html).toContain("Import needs memory");
    expect(html).toContain("Your organization has turned memory off.");
    expect(html).not.toContain('data-testid="import-source"');
  });

  it("polls every 3 s while uploading or reading, never otherwise", () => {
    const opts = importQueryOptions(id(1));
    const at = (status: ImportView["status"] | undefined) =>
      opts.refetchInterval({ state: { data: status ? view({ status }) : undefined } });
    expect(at("uploading")).toBe(3000);
    expect(at("parsing")).toBe(3000);
    for (const s of ["ready", "applied", "failed", "undone", "expired"] as const) expect(at(s)).toBe(false);
    expect(at(undefined)).toBe(false);
    expect(refetchIntervalFor("parsing")).toBe(3000);
    expect(opts.queryKey).toEqual(["import", id(1)]);
    expect(importQueryOptions(null).enabled).toBe(false);
  });
});
