import {
  ApplyImportResponse,
  type ConnectorFindPersonResponse,
  EXPORT_PROMPT,
  IMPORT_SOURCES,
  type ImportItem,
  type ImportListItem,
  type ImportListResponse,
  type ImportRoutine,
  type ImportView,
  type MemoryScopeList,
  type MeResponse,
  type UndoPreview,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { filesPath } from "@/lib/file-refs";
import { IMPORT_SENTENCES, initialSelection, routinePrefill, selectionSummary } from "@/lib/import-model";
import {
  connectorFindKey,
  findConnectorFor,
  importKeys,
  importQueryOptions,
  refetchIntervalFor,
} from "@/lib/import-queries";
import { memoryKeys } from "@/lib/memory-queries";
import { queryKeys } from "@/lib/queries";
import { importPath } from "../model";
import { ImportRefused } from "./import-dropzone";
import { fileActionFor, ImportPage, refusalOf, sendUpload } from "./import-page";
import { applyErrorSentence, ImportPreview, PreviewFooter, PreviewGroup } from "./import-preview";
import { ImportResult, RoutineRow, ServiceOutcome, ServiceRow } from "./import-result";
import { SOURCE_ORDER } from "./import-sources";
import { ImportUndoDialog } from "./import-undo-dialog";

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
  sheets: [] as Record<string, unknown>[],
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

vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: { open?: boolean; children: ReactNode }) =>
      props.open ? createElement("div", { "data-dialog": "open" }, props.children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children),
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});
// The existing automation form (R12), recorded with its props: what Create automation… opens it with.
vi.mock("@/components/automations/automation-editor-sheet", () => ({
  AutomationEditorSheet: (props: Record<string, unknown>) => {
    h.sheets.push(props);
    return null;
  },
}));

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
  prime?: (qc: QueryClient) => void;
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
  seed.prime?.(qc);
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
  h.sheets.length = 0;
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
      "Your memory, topics, skills, jobs, loops and missions are read. IDEM's own system files and heartbeat are skipped, and so are images, PDFs and other files that aren't Markdown.",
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

  it("the title keeps a 12rem basis so on a phone the controls wrap below it instead of squeezing it to a word a line", () => {
    const html = renderPage({ search: "source=paste" });
    const title = html.match(/<span class="([^"]*)">Prompt for your old assistant<\/span>/);
    expect(title?.[1]).toContain("flex-[1_1_12rem]");
    expect(title?.[1]).not.toMatch(/(^| )flex-1( |$)/);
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

  it("a refused /uploaded (a 429 too) ends the import with its refusal instead of staying on Uploading", async () => {
    const ctx = { source: "chatgpt" as const, size: 3 * MiB };
    const run = (markUploaded: () => Promise<unknown>, controller = new AbortController()) => {
      const discard = vi.fn();
      const put = vi.fn(async () => undefined);
      const done = sendUpload({ put, markUploaded, discard }, controller.signal, ctx);
      return { done, discard, put };
    };

    const limited = run(() => Promise.reject(new ApiRequestError(429, "rate_limited", "Too many requests")));
    expect(await limited.done).toEqual({ code: "failed", ctx });
    expect(limited.put).toHaveBeenCalledOnce();
    expect(limited.discard).toHaveBeenCalledOnce();

    const daily = run(() => Promise.reject(new ApiRequestError(429, "daily_limit", "x")));
    expect((await daily.done)?.code).toBe("daily_limit");

    const ok = run(() => Promise.resolve(view({ status: "parsing" })));
    expect(await ok.done).toBeNull();
    expect(ok.discard).not.toHaveBeenCalled();

    // The person's own Cancel already discarded it: no second discard, no refusal.
    const controller = new AbortController();
    const cancelled = run(() => {
      controller.abort();
      return Promise.reject(new DOMException("aborted", "AbortError"));
    }, controller);
    expect(await cancelled.done).toBeNull();
    expect(cancelled.discard).not.toHaveBeenCalled();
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

// ---------------------------------------------------------------- Task 3: preview, result, undo (§ 4.8 – § 4.13)

const HASH = "c0ffee".repeat(10).concat("c0ff");
const SCOPE = id(300);
const CHAT = id(400);

function item(n: number, over: Partial<ImportItem> = {}): ImportItem {
  return {
    id: `item-${n}`,
    group: "memory",
    title: `Memory ${n}`,
    bytes: 1600,
    flag: null,
    text: `What item ${n} says.`,
    ...over,
  };
}

/** A read ChatGPT export: memory, instructions, a flagged about, a cut conversation, a hostile title, a routine, services. */
function readyView(items?: ImportItem[]): ImportView {
  const all = items ?? [
    item(1),
    item(2, { title: "<img src=x onerror=alert(1)>" }),
    item(3, { group: "instructions", title: "How to answer" }),
    item(4, { group: "about", title: "About me", flag: "secret_removed" }),
    item(5, {
      group: "conversations",
      title: "Trip to Lisbon",
      text: "We talked about the trip.\n[cut: longer than 16 KB]",
    }),
    item(6, { group: "routines", title: "Morning brief" }),
    item(7, { group: "services", title: "Holded" }),
    item(8, { group: "services", title: "Notion" }),
  ];
  return view({
    status: "ready",
    parsedAt: "2026-12-11T10:42:00.000Z",
    itemCount: all.length,
    preview: { source: "chatgpt", items: all, hash: HASH, bytes: all.reduce((n, i) => n + i.bytes, 0) },
  });
}

const scopes = (qc: QueryClient) =>
  qc.setQueryData<MemoryScopeList>(memoryKeys.scopes, {
    scopes: [
      {
        id: SCOPE,
        kind: "personal",
        label: "Nova",
        agentId: AGENT,
        unitId: null,
        unitKind: null,
        viewerCan: [],
      },
    ],
  });

const ROUTINE: ImportRoutine = {
  name: "Morning brief",
  scheduleText: "Every weekday at 8",
  instructions: "Summarise my calendar and unread mail.",
};
const APPLIED: ApplyImportResponse = {
  chatId: CHAT,
  counts: { memory: 30, instructions: 1, about: 1, conversations: 7, routines: 1 },
  routines: [ROUTINE],
  services: [{ name: "Holded" }],
};

function appliedView(over: Partial<ImportView> = {}): ImportView {
  const appliedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  return readyView().preview
    ? {
        ...readyView(),
        status: "applied",
        chatId: CHAT,
        appliedAt,
        parsedAt: "2026-12-11T10:42:00.000Z",
        ...over,
      }
    : view();
}

function found(over: Partial<ConnectorFindPersonResponse["result"]> = {}): ConnectorFindPersonResponse {
  return {
    query: "Holded",
    result: { catalog: [], directory: [], registry: [], keys: [], registryState: "ok", ...over },
    offer: null,
  };
}

/** The href of the link with this test id (classes hold `>`, so the tag is read up to its href). */
const hrefOf = (html: string, testId: string) =>
  html.match(new RegExp(`data-testid="${testId}"[^"]*"[^"]*"[^h]*href="([^"]*)"`))?.[1] ?? null;
const groupsIn = (html: string) =>
  [...html.matchAll(/data-testid="import-group" data-group="([a-z]+)"/g)].map((m) => m[1]);

describe("preview (§ 4.8, D-17, U-9, U-10)", () => {
  it("every item as plain text, grouped in § 4.8's order, all checked, flags and the cut line", () => {
    const v = readyView();
    const html = renderPage({ search: `id=${v.id}`, one: v });
    expect(html).toContain('data-testid="import-preview"');
    expect(html).toContain(">Review what comes over<");
    expect(html).toMatch(/From ChatGPT · read [^<]+ · kept for 7 days/);
    expect(groupsIn(html)).toEqual([
      "memory",
      "instructions",
      "about",
      "routines",
      "conversations",
      "services",
    ]);
    // Every selectable item and group is checked; services have no checkbox.
    const boxes = [...html.matchAll(/<input type="checkbox"[^>]*>/g)].map((m) => m[0]);
    expect(boxes).toHaveLength(6 + 5);
    for (const b of boxes) expect(b).toContain('checked=""');
    expect(count(html, 'data-testid="import-item"')).toBe(6);
    expect(html).toMatch(/data-testid="import-item" data-flag="secret_removed"/);
    expect(html).toContain("Secret removed");
    expect(html).toMatch(/data-testid="import-item" data-cut="16 KB"/);
    expect(html).toContain("Cut to 16 KB");
    // A hostile title is text, never markup.
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // Services: one line of names and the note, nothing to tick.
    const services = html.split('data-group="services"')[1] ?? "";
    expect(services).toContain("Holded, Notion");
    expect(decode(services)).toContain(
      "These aren't saved. After the import you can look for a connector for each.",
    );
    expect(services).not.toContain('type="checkbox"');
  });

  it("says how many items stayed out, and says nothing when all of them fit", () => {
    const v = readyView();
    const page = (leftOut?: number) =>
      decode(
        renderPage({
          search: `id=${v.id}`,
          one: { ...v, preview: v.preview ? { ...v.preview, ...(leftOut ? { leftOut } : {}) } : null },
        }),
      );
    expect(page()).not.toContain("import-left-out");
    expect(page(1)).toContain(
      "1 item was left out: too big for one import, or with a secret we couldn't remove. It's still in your export.",
    );
    expect(page(4)).toContain("4 items were left out");
  });

  it("groups open up to 20 items, longer ones collapsed (CD-4)", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => item(i + 1));
    const open = renderToStaticMarkup(
      <PreviewGroup
        group="memory"
        items={twenty}
        selection={new Set(twenty.map((i) => i.id))}
        disabled={false}
        onToggle={() => {}}
      />,
    );
    expect(open).toMatch(
      /data-testid="import-group-toggle"[^>]*aria-expanded="true"|aria-expanded="true"[^>]*data-testid="import-group-toggle"/,
    );
    expect(count(open, 'data-testid="import-item"')).toBe(20);
    const many = [...twenty, item(21)];
    const shut = renderToStaticMarkup(
      <PreviewGroup group="memory" items={many} selection={new Set()} disabled={false} onToggle={() => {}} />,
    );
    expect(shut).toMatch(/aria-expanded="false"/);
    expect(shut).not.toContain('data-testid="import-item"');
  });

  it("every group and item checkbox sits in a 44 px label and Show / Hide is 44 px wide on phones (touch targets below 1024)", () => {
    const two = [item(1), item(2)];
    const html = renderToStaticMarkup(
      <PreviewGroup
        group="memory"
        items={two}
        selection={new Set(["item-1"])}
        disabled={false}
        onToggle={() => {}}
      />,
    );
    const boxes = [...html.matchAll(/<label class="([^"]*)"><input type="checkbox"/g)].map((m) => m[1] ?? "");
    expect(boxes).toHaveLength(3);
    for (const cls of boxes) {
      expect(cls).toContain("max-lg:size-11");
      expect(cls).toContain("max-lg:-m-3");
    }
    expect(count(html, 'type="checkbox"')).toBe(3);
    // Show / Hide is at least 44 px wide on phones too ("Hide" alone is narrower).
    const toggles = [...html.matchAll(/<button[^>]*data-testid="import-item-toggle"[^>]*>/g)].map(
      (m) => m[0],
    );
    expect(toggles).toHaveLength(2);
    for (const t of toggles) expect(t).toMatch(/max-lg:h-11 max-lg:min-w-11/);
  });

  it("an item's title keeps a 10rem basis so on a phone its badges wrap below it instead of squeezing it to a letter", () => {
    const html = renderToStaticMarkup(
      <PreviewGroup
        group="conversations"
        items={[item(1, { group: "conversations", flag: "secret_removed" })]}
        selection={new Set(["item-1"])}
        disabled={false}
        onToggle={() => {}}
      />,
    );
    const title = html.match(/<span class="([^"]*)" title="[^"]*"><span/);
    expect(title?.[1]).toContain("flex-[1_1_10rem]");
    expect(title?.[1]).not.toMatch(/(^| )flex-1( |$)/);
    expect(html).toContain('data-testid="import-item-secret"');
  });

  it("a group partly chosen reads mixed", () => {
    const two = [item(1), item(2)];
    const html = renderToStaticMarkup(
      <PreviewGroup
        group="memory"
        items={two}
        selection={new Set(["item-1"])}
        disabled={false}
        onToggle={() => {}}
      />,
    );
    expect(html).toContain('aria-checked="mixed"');
    expect(html).toContain('aria-label="Bring over all Memory"');
    expect(html).toContain("1 of 2");
  });

  it("footer: what is chosen, where it lands, and Bring over off at 0", () => {
    // 41 of 42 chosen, 64 KB between them.
    const items = [...Array.from({ length: 40 }, (_, i) => item(i + 1)), item(41, { bytes: 1536 }), item(42)];
    const preview = { source: "chatgpt" as const, items, hash: HASH, bytes: 0 };
    const selection = initialSelection(preview);
    selection.delete("item-42");
    const summary = selectionSummary(preview, selection);
    expect(summary).toEqual({ selected: 41, total: 42, bytes: 64 * 1024 });
    const footer = (n: typeof summary) =>
      decode(
        renderToStaticMarkup(
          <PreviewFooter
            agentName="Nova"
            folder="imported/chatgpt/2026-12-11"
            summary={n}
            busy={false}
            onDiscard={() => {}}
            onBringOver={() => {}}
          />,
        ),
      );
    const html = footer(summary);
    expect(html).toMatch(/role="status" data-testid="import-selection"[^>]*>41 of 42 items · 64 KB</);
    expect(html).toContain("Saved in Nova's private memory for you, under imported/chatgpt/2026-12-11.");
    expect(html).toContain('data-testid="import-discard"');
    expect(h.buttons.get("import-apply")?.disabled).toBe(false);
    expect(html).not.toContain("Pick at least one item.");

    const none = footer({ selected: 0, total: 42, bytes: 0 });
    expect(h.buttons.get("import-apply")?.disabled).toBe(true);
    expect(none).toContain("Pick at least one item.");
    expect(none).toMatch(/aria-describedby="import-apply-reason-[^"]+"/);

    // The page's own footer reads the whole preview and lands in the read day's folder.
    const v = readyView();
    const page = decode(renderPage({ search: `id=${v.id}`, one: v }));
    expect(page).toContain("Saved in Nova's private memory for you, under imported/chatgpt/2026-12-11.");
    expect(page).toMatch(/data-testid="import-selection"[^>]*>6 of 6 items · /);
  });

  it("bring over posts exactly the chosen ids and the preview's hash", async () => {
    vi.mocked(api.post).mockResolvedValue(APPLIED);
    const v = readyView();
    renderPage({}, <ImportPreview view={v} agent={NOVA} onApplied={() => {}} onDiscarded={() => {}} />);
    h.buttons.get("import-apply")?.onClick?.();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith(`/api/v1/imports/${v.id}/apply`, {
      body: { itemIds: ["item-1", "item-2", "item-3", "item-4", "item-5", "item-6"], previewHash: HASH },
      schema: ApplyImportResponse,
    });
  });

  it("apply errors read § 4.9's sentences", () => {
    expect(applyErrorSentence(new ApiRequestError(409, "preview_stale", "x"), "Nova")).toBe(
      "This preview changed. Review it again.",
    );
    expect(applyErrorSentence(new ApiRequestError(409, "memory_scope_full", "x"), "Nova")).toBe(
      "Your memory is full for Nova. Delete some files, then try again.",
    );
    expect(applyErrorSentence(new ApiRequestError(0, "network_error", "x"), "Nova")).toBe(
      IMPORT_SENTENCES.offline,
    );
    expect(applyErrorSentence(new ApiRequestError(500, "internal", "x"), "Nova")).toBe(
      "Couldn't bring it over. Try again.",
    );
  });
});

describe("result (§ 4.10, D-18)", () => {
  const renderResult = (
    apply: ApplyImportResponse | null,
    over: Partial<ImportView> = {},
    now = new Date(),
  ) =>
    decode(
      renderPage(
        { prime: scopes },
        <ImportResult view={appliedView(over)} apply={apply} agent={NOVA} now={now} onUndo={() => {}} />,
      ),
    );

  it("Imported from ChatGPT with the counts, the next step, Files and the import chat", () => {
    const html = renderResult(APPLIED);
    expect(html).toContain('data-testid="import-result"');
    expect(html).toContain("Imported from ChatGPT");
    expect(html).toContain('data-testid="import-counts"');
    expect(html).toContain(
      "Nova is reading them now in a new chat and will suggest updates to your profile.",
    );
    // The folder's route (Next drops a final `/`; the Files page reads the folder from the tree).
    const files = filesPath(AGENT, "memory", `${SCOPE}/imported/chatgpt/2026-12-11`);
    expect(hrefOf(html, "import-open-files")).toBe(files);
    expect(hrefOf(html, "import-open-chat")).toBe(`/agent/c/${CHAT}`);
    expect(html).toContain("Open «Import from ChatGPT»");
  });

  it("no chat: the agent is off, and no open-chat button", () => {
    const html = renderResult(null, { chatId: null });
    expect(html).toContain("Nova is turned off. It reads them when it's back on.");
    expect(html).not.toContain('data-testid="import-open-chat"');
    expect(html).toContain('data-testid="import-open-files"');
  });

  it("a reload reads the result from the import view on the page", () => {
    const v = appliedView();
    const html = decode(renderPage({ search: `id=${v.id}`, one: v, prime: scopes }));
    expect(html).toContain("Imported from ChatGPT");
    expect(html).not.toContain('data-testid="import-preview"');
    expect(hrefOf(html, "import-open-chat")).toBe(`/agent/c/${CHAT}`);
  });

  it("routines → Create automation… opens the prefilled sheet", () => {
    renderResult(APPLIED);
    expect(h.buttons.has("import-routine-create")).toBe(true);
    expect(h.sheets).toHaveLength(1);
    expect(h.sheets[0]).toMatchObject({
      open: false,
      id: null,
      fixedAgentId: AGENT,
      titleOverride: "New automation",
      prefill: routinePrefill(ROUTINE),
    });
    expect(routinePrefill(ROUTINE)).toEqual({
      name: "Morning brief",
      scheduleText: "Every weekday at 8",
      instructions: "Summarise my calendar and unread mail.",
    });

    // The row's button asks to open it; open, the sheet gets open = true. Nothing is saved before its own button.
    const onOpenChange = vi.fn();
    const row = (open: boolean, createdId: string | null = null) => {
      h.sheets.length = 0;
      return decode(
        renderToStaticMarkup(
          <RoutineRow
            routine={ROUTINE}
            agentId={AGENT}
            open={open}
            createdId={createdId}
            onOpenChange={onOpenChange}
            onCreated={() => {}}
          />,
        ),
      );
    };
    const html = row(false);
    expect(html).toContain("Morning brief");
    expect(html).toContain("Every weekday at 8");
    h.buttons.get("import-routine-create")?.onClick?.();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    row(true);
    expect(h.sheets[0]).toMatchObject({ open: true, prefill: routinePrefill(ROUTINE) });
    expect(api.post).not.toHaveBeenCalled();
    // Created: the row links to it.
    const done = row(false, id(500));
    expect(done).toContain('data-testid="import-routine-done"');
    expect(done).toContain(`href="/bots/automations?edit=${id(500)}"`);
    // Its Open link is a 44 × 44 target on phones.
    expect(done).toMatch(/<a [^>]*max-lg:min-h-11 max-lg:min-w-11[^>]*href="\/bots\/automations/);
  });

  it("services → Find a connector calls POST /connectors/find", async () => {
    vi.mocked(api.post).mockResolvedValue(found());
    await findConnectorFor({ query: "Holded", agentId: AGENT });
    expect(api.post).toHaveBeenCalledWith("/api/v1/connectors/find", {
      body: { query: "Holded", agentId: AGENT },
      schema: expect.anything(),
    });

    const html = renderResult(APPLIED);
    expect(html).toContain("Holded");
    expect(html).toContain('data-testid="import-service-find"');
    expect(html).toContain("Find a connector");
    expect(html).not.toContain('data-testid="import-service-result"');

    const withResult = (result: ConnectorFindPersonResponse, node?: ReactNode) =>
      decode(
        renderPage(
          { prime: (qc) => qc.setQueryData(connectorFindKey(AGENT, "Holded"), result) },
          node ?? <ServiceRow service={{ name: "Holded" }} agentId={AGENT} />,
        ),
      );
    const nothing = withResult(found());
    expect(nothing).toContain('data-testid="import-service-result"');
    expect(nothing).toContain("No connector found for Holded.");
    expect(nothing).not.toContain("Couldn't search the public registry.");

    const failed = withResult(found({ registryState: "failed" }));
    expect(failed).toMatch(
      /text-amber-700[^>]*>.*Couldn't search the public registry\. The organization's connectors were searched\./s,
    );

    const offered = withResult(
      found(),
      <ServiceRow
        service={{ name: "Holded" }}
        agentId={AGENT}
        renderServiceOffer={({ service, result }) => (
          <p data-testid="offer-body">
            {service.name}:{result.query}
          </p>
        )}
      />,
    );
    expect(offered).toContain('<p data-testid="offer-body">Holded:Holded</p>');
    expect(offered).not.toContain('data-testid="import-service-result"');
  });

  it("found connectors are listed by name as plain text", () => {
    const html = decode(
      renderToStaticMarkup(
        <ServiceOutcome
          name="Holded"
          result={found({
            catalog: [
              {
                name: "Holded <b>MCP</b>",
                host: "mcp.holded.com",
                auth: "oauth",
                state: "not_connected",
                checked: true,
              },
            ],
          })}
        />,
      ),
    );
    expect(html).not.toContain("No connector found");
    expect(
      renderToStaticMarkup(
        <ServiceOutcome
          name="x"
          result={found({
            catalog: [{ name: "<b>x</b>", host: "h", auth: "none", state: "not_connected", checked: false }],
          })}
        />,
      ),
    ).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("Holded");
  });
});

describe("undo (§ 4.13, D-19)", () => {
  it("Undo import while it can be undone, the sentence after 30 days", () => {
    const html = decode(
      renderPage(
        { prime: scopes },
        <ImportResult view={appliedView()} apply={null} agent={NOVA} now={new Date()} onUndo={() => {}} />,
      ),
    );
    expect(html).toContain('data-testid="import-undo"');
    expect(html).toContain("Undo import");
    expect(html).toMatch(/Undo deletes what it added\. Available until \d{1,2} [A-Z][a-z]{2}\./);

    const old = appliedView({ appliedAt: new Date(Date.now() - 31 * 86_400_000).toISOString() });
    const gone = decode(
      renderPage(
        { prime: scopes },
        <ImportResult view={old} apply={null} agent={NOVA} now={new Date()} onUndo={() => {}} />,
      ),
    );
    expect(gone).toContain("This import can't be undone anymore.");
    expect(gone).not.toContain('data-testid="import-undo"');
  });

  const dialog = (preview: UndoPreview) =>
    decode(
      renderPage(
        { prime: (qc) => qc.setQueryData(importKeys.undoPreview(id(1)), preview) },
        <ImportUndoDialog open importId={id(1)} source="chatgpt" agentId={AGENT} onOpenChange={() => {}} />,
      ),
    );

  it("the dialog says what it deletes and lists the files that stay", () => {
    const html = dialog({
      deletable: 39,
      kept: [
        { path: "imported/chatgpt/2026-12-11/memory/work.md" },
        { path: "imported/chatgpt/2026-12-11/about.md" },
      ],
    });
    expect(html).toContain('data-testid="import-undo-dialog"');
    expect(html).toContain("Undo the import from ChatGPT?");
    expect(html).toContain("It deletes the 39 files this import added that you haven't changed.");
    expect(html).toContain("You changed 2 of them, so they stay:");
    const kept = html.split('data-testid="import-undo-kept"')[1] ?? "";
    expect(kept).toContain("imported/chatgpt/2026-12-11/memory/work.md");
    expect(kept).toContain("imported/chatgpt/2026-12-11/about.md");
    expect(html).toContain("The import chat and your profile stay as they are.");
    expect(html).toContain(">Cancel<");
    expect(html).toMatch(/data-testid="import-undo-confirm"[^>]*>.*Undo import/s);
    expect(h.buttons.get("import-undo-confirm")?.disabled).toBe(false);
    expect(h.buttons.get("import-undo-confirm")?.variant).toBe("destructive");
  });

  it("no edited file: no list", () => {
    const html = dialog({ deletable: 1, kept: [] });
    expect(html).toContain("It deletes the 1 file this import added that you haven't changed.");
    expect(html).not.toContain('data-testid="import-undo-kept"');
    expect(html).not.toContain("so they stay");
  });

  it("undone: the step says so and starts again", () => {
    const v = view({ status: "undone", undoneAt: "2026-12-11T12:00:00.000Z" });
    const html = renderPage({ search: `id=${v.id}`, one: v });
    expect(html).toContain('data-testid="import-undone"');
    expect(html).toContain("This import was undone.");
    expect(html).toContain("Start again");
  });
});
