import type {
  MemoryFileMeta,
  MemoryScope,
  PersonalAgent,
  SandboxFileEntry,
  SandboxStatusView,
  SavedFileList,
  SavedQuota,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentRoute } from "@/components/agent/model";
import { ApiRequestError } from "@/lib/api";
import { fileKeys } from "@/lib/file-query-keys";
import { FILES_TREE_DEFAULT_EXPANDED } from "@/lib/files-tree";
import { memoryKeys } from "@/lib/memory-queries";
import { permissionKeys } from "@/lib/permissions";
import { sandboxKeys } from "@/lib/sandbox-queries";
import { askPinItem, FilesPage, folderImages, keepFilesExpansion } from "./files-page";
import { quotaLine, SavedQuotaLine } from "./saved-quota-line";

const viewport = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/hooks/use-media-query", async (original) => ({
  ...(await original<typeof import("@/hooks/use-media-query")>()),
  useIsDesktop: () => viewport.desktop,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f/files",
  useSearchParams: () => new URLSearchParams(""),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/**
 * The Files page (07.25 D-01…D-04, D-31, D-41; UI-SPEC § 2.3, § 2.6, § 12): each root's own state and panel, a failed
 * root that keeps the others, the empty and unavailable states, the Saved quota line and the dock after Ask, rendered to
 * static markup from a seeded query cache as the web project's component tests do (the server snapshot is the desktop
 * layout).
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const SCOPE = "5c2d7e10-1a2b-4c3d-8e4f-000000000001";
const ME = "5c2d7e10-1a2b-4c3d-8e4f-000000000099";
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const nova: PersonalAgent = {
  id: AGENT,
  name: "Nova",
  avatarUrl: null,
  color: "rose",
  status: "ready",
  dmId: null,
  unreadChats: 0,
} as PersonalAgent;

const scope: MemoryScope = {
  id: SCOPE,
  kind: "personal",
  label: "You & Nova",
  agentId: AGENT,
  unitId: null,
  unitKind: null,
  viewerCan: ["read", "write"],
} as MemoryScope;

const planFile: MemoryFileMeta = {
  id: "5c2d7e10-1a2b-4c3d-8e4f-000000000002",
  scopeId: SCOPE,
  path: "plan.md",
  version: 1,
  bytes: 120,
  updatedAt: "2026-12-01T10:00:00.000Z",
  updatedBy: { kind: "user", id: ME, displayName: "Sam", onBehalfOf: null },
} as MemoryFileMeta;

function status(over: Partial<SandboxStatusView> = {}): SandboxStatusView {
  return {
    agentId: AGENT,
    state: "running",
    runtime: null,
    lastActiveAt: null,
    diskBytes: 0,
    diskQuotaBytes: GiB,
    cpuMsToday: 0,
    org: { cpuMinutesToday: 0, cpuMinutesPerDay: 600 },
    limits: { cpus: 1, memoryBytes: GiB, pids: 256, idleStopMinutes: 30 },
    packages: 0,
    teamBot: false,
    stopReason: null,
    viewerCan: { files: true, control: true },
    ...over,
  } as SandboxStatusView;
}

const quota = (over: Partial<SavedQuota> = {}): SavedQuota => ({
  usedBytes: 0,
  maxBytes: GiB,
  usedCount: 0,
  maxCount: 2000,
  ...over,
});

type Seed = {
  sandbox?: SandboxStatusView | "404";
  uploads?: "error";
  saved?: SavedFileList["items"];
  /** Sandbox listings by folder path ("" is the root), as `GET …/sandbox/files?path=` answers them. */
  sandboxLists?: Record<string, SandboxFileEntry[]>;
};

const entry = (path: string, kind: "file" | "dir"): SandboxFileEntry => ({
  path,
  name: path.split("/").pop() ?? path,
  kind,
  size: kind === "file" ? 120 : null,
  modifiedAt: "2026-12-01T10:00:00.000Z",
  hidden: false,
});

function client(): QueryClient {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
}

function seedError(qc: QueryClient, queryKey: readonly unknown[], error: Error) {
  qc.getQueryCache()
    .build(qc, { queryKey: [...queryKey] })
    .setState({ status: "error", error, fetchStatus: "idle", data: undefined });
}

function render(
  route: Pick<Extract<AgentRoute, { kind: "files" }>, "root" | "ref">,
  seed: Seed = {},
): string {
  const qc = client();
  qc.setQueryData(permissionKeys.mine, { permissions: ["memory.read", "bot.read"] });
  qc.setQueryData(memoryKeys.scopes, { scopes: [scope] });
  qc.setQueryData(memoryKeys.files(SCOPE), { scope, files: [planFile] });
  if (seed.sandbox === "404")
    seedError(qc, sandboxKeys.status(AGENT), new ApiRequestError(404, "not_found", "gone"));
  else qc.setQueryData(sandboxKeys.status(AGENT), seed.sandbox ?? status());
  qc.setQueryData(sandboxKeys.list(AGENT, ""), { path: "", entries: [] });
  for (const [path, entries] of Object.entries(seed.sandboxLists ?? {}))
    qc.setQueryData(sandboxKeys.list(AGENT, path), { path, entries });
  if (seed.uploads === "error") seedError(qc, fileKeys.uploads(AGENT, ""), new Error("boom"));
  else
    qc.setQueryData(fileKeys.uploads(AGENT, ""), {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [null],
    });
  qc.setQueryData<SavedFileList>(fileKeys.saved, { items: seed.saved ?? [] });
  qc.setQueryData<SavedQuota>(fileKeys.savedQuota, quota());
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <FilesPage agent={nova} route={{ kind: "files", botId: AGENT, ...route }} />
    </QueryClientProvider>,
  );
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** The markup of the element carrying `data-testid="{id}"`, up to the next sibling test id (enough for `toContain`). */
const section = (html: string, id: string) => {
  const at = html.indexOf(`data-testid="${id}"`);
  return at < 0 ? "" : html.slice(at);
};

describe("FilesPage", () => {
  it("an asleep sandbox keeps its root and says so; Wake it only for people who control it", () => {
    const asleep = render({ root: "sandbox", ref: [] }, { sandbox: status({ state: "stopped" }) });
    const tree = section(asleep, "files-tree");
    expect(tree).toContain('data-root="sandbox"');
    expect(text(tree)).toContain("Asleep");
    const panel = text(section(asleep, "files-root-panel"));
    expect(panel).toContain("Nova's sandbox is asleep");
    expect(panel).toContain("Its files are here as it left them. It wakes when Nova needs it.");
    expect(asleep).toContain('data-testid="sandbox-wake"');
    expect(text(section(asleep, "sandbox-wake"))).toContain("Wake it");

    const viewer = render(
      { root: "sandbox", ref: [] },
      { sandbox: status({ state: "stopped", viewerCan: { files: true, control: false } }) },
    );
    expect(text(section(viewer, "files-root-panel"))).toContain("Nova's sandbox is asleep");
    expect(viewer).not.toContain('data-testid="sandbox-wake"');
  });

  it("no sandbox answer means no Sandbox root", () => {
    const html = render({ root: null, ref: [] }, { sandbox: "404" });
    expect(html).toContain('data-testid="files-tree"');
    expect(html).not.toContain('data-root="sandbox"');
    expect(text(section(html, "files-tree"))).not.toContain("Sandbox");
  });

  it("folders opened before a navigation stay open on the next mount, so name search still covers them (CD-2)", () => {
    // Every Files URL is its own page segment, so the page mounts again on each one (a phone level, a file opened).
    const lists = {
      "": [entry("reports", "dir")],
      reports: [entry("reports/q3-plan.md", "file")],
    };
    const before = render({ root: null, ref: [] }, { sandboxLists: lists });
    expect(text(section(before, "files-tree"))).not.toContain("q3-plan.md");

    keepFilesExpansion(AGENT, ["root:memory", "root:uploads", "root:sandbox", "sandbox:reports/"]);
    const after = render({ root: null, ref: [] }, { sandboxLists: lists });
    expect(text(section(after, "files-tree"))).toContain("q3-plan.md");

    // Another agent's page starts from the defaults.
    keepFilesExpansion("6c1e0b5f-0d8e-4d6b-9a52-0d6f1c1d2e3f", ["root:sandbox"]);
    expect(text(section(render({ root: null, ref: [] }, { sandboxLists: lists }), "files-tree"))).toContain(
      "q3-plan.md",
    );
    keepFilesExpansion(AGENT, FILES_TREE_DEFAULT_EXPANDED);
    expect(
      text(section(render({ root: null, ref: [] }, { sandboxLists: lists }), "files-tree")),
    ).not.toContain("q3-plan.md");
  });

  it("a sandbox not created yet says so in its panel, without a button", () => {
    const html = render({ root: "sandbox", ref: [] }, { sandbox: status({ state: "absent" }) });
    const panel = text(section(html, "files-root-panel"));
    expect(panel).toContain("Nova has no sandbox yet");
    expect(panel).toContain("It's created the first time Nova needs one.");
    expect(html).not.toContain('data-testid="sandbox-wake"');
  });

  it("a failed root keeps the others", () => {
    const html = render({ root: "uploads", ref: [] }, { uploads: "error" });
    const tree = text(section(html, "files-tree"));
    expect(tree).toContain("Couldn't load your chat files.");
    expect(tree).toContain("Try again");
    expect(tree).toContain("Memory");
    expect(tree).toContain("Saved");
  });

  it("opens Docs on the six most recent files, with Memory folded away", () => {
    const html = render(
      { root: null, ref: [] },
      {
        saved: [
          {
            id: "5c2d7e10-1a2b-4c3d-8e4f-000000000005",
            name: "offer.pdf",
            folder: "contracts/",
            size: 2048,
            contentType: "application/pdf",
            sha256: "a".repeat(64),
            version: 1,
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
        ],
      },
    );
    expect(text(section(html, "docs-recent"))).toContain("Recent files offer.pdf Saved / contracts");
    expect(html).not.toContain('data-testid="files-empty"');
    expect(html).not.toContain('data-kind="scope"');
  });

  it("puts recent documents before folders on a phone without pushing browse off screen", () => {
    viewport.desktop = false;
    try {
      const saved = Array.from({ length: 5 }, (_, i) => ({
        id: `5c2d7e10-1a2b-4c3d-8e4f-00000000000${i}`,
        name: `report-${i}.pdf`,
        folder: "",
        size: 2048,
        contentType: "application/pdf",
        sha256: "a".repeat(64),
        version: 1,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: `2026-12-0${i + 1}T10:00:00.000Z`,
      }));
      const html = render({ root: null, ref: [] }, { saved });
      expect(html).toContain("report-4.pdf");
      expect(html).not.toContain("report-1.pdf");
      expect(html.indexOf('data-testid="docs-recent"')).toBeLessThan(
        html.indexOf('data-testid="files-level"'),
      );
      expect(html).toContain("Show all 5");
    } finally {
      viewport.desktop = true;
    }
  });

  it("nothing open shows the empty state", () => {
    const html = render({ root: null, ref: [] });
    const empty = text(section(html, "files-empty"));
    expect(empty).toContain("Pick a file to open it");
    expect(empty).toContain("Find saved files and attachments from your chats with Nova in Uploads.");
  });

  it("a malformed ref is unavailable and never asks the API", () => {
    const html = render({ root: "sandbox", ref: ["..", "x"] });
    const unavailable = text(section(html, "files-unavailable"));
    expect(unavailable).toContain("This file isn't available");
    expect(unavailable).toContain("It may have been deleted or moved, or you can't open it.");
    expect(unavailable).toContain("Back to Docs");
  });

  it("the Saved panel says nothing is saved yet and shows the quota line", () => {
    const html = render({ root: "saved", ref: [] });
    const panel = text(section(html, "files-root-panel"));
    expect(panel).toContain("Nothing saved yet");
    expect(panel).toContain(
      "Use Save to Docs on any attachment to keep a copy here. Copies stay even if the message is deleted.",
    );
    expect(panel).toContain("0 B of 1 GB · 0 of 2,000 files");
  });
});

describe("quotaLine and SavedQuotaLine", () => {
  it("reads used of max in the sandbox meter's units, near from 90 % of bytes or files", () => {
    expect(quotaLine(quota({ usedBytes: 512 * MiB, usedCount: 40 }))).toMatchObject({
      text: "512 MB of 1 GB · 40 of 2,000 files",
      near: false,
    });
    const bytes = quotaLine(quota({ usedBytes: Math.round(0.95 * GiB), usedCount: 40 }));
    expect(bytes.near).toBe(true);
    expect(bytes.text.startsWith("Almost full: ")).toBe(true);
    const files = quotaLine(quota({ usedBytes: 2 * MiB, usedCount: 1800 }));
    expect(files.near).toBe(true);
    expect(files.text).toBe("Almost full: 2 MB of 1 GB · 1,800 of 2,000 files");
  });

  it("labels its meter and turns amber only when near", () => {
    const calm = renderToStaticMarkup(
      <SavedQuotaLine quota={quota({ usedBytes: 512 * MiB, usedCount: 40 })} />,
    );
    expect(calm).toContain('data-testid="saved-quota"');
    expect(calm).toContain('aria-label="Saved files storage"');
    expect(calm).toContain('aria-valuetext="512 MB of 1 GB"');
    expect(calm).not.toContain("text-amber-800");
    const near = renderToStaticMarkup(
      <SavedQuotaLine quota={quota({ usedBytes: 2 * MiB, usedCount: 1900 })} />,
    );
    expect(near).toContain("text-amber-800 dark:text-amber-300");
  });
});

describe("askPinItem", () => {
  it("pins the chat an Ask went to beside the file on wide screens only", () => {
    expect(askPinItem("c1", "a1", true)).toEqual({ kind: "agent_chat", conversationId: "c1", agentId: "a1" });
    expect(askPinItem("c1", "a1", false)).toBeNull();
  });
});

describe("folderImages", () => {
  const entry = (path: string, kind: "file" | "dir" = "file") => ({
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
    kind,
    size: kind === "dir" ? null : 10,
    modifiedAt: "2026-12-01T10:00:00.000Z",
    hidden: false,
  });

  it("keeps the folder's raster images in the listing's order, the open one included", () => {
    const list = [
      entry("photos/1-dawn.png"),
      entry("photos/notes.txt"),
      entry("photos/old", "dir"),
      entry("photos/2-noon.JPG"),
      entry("photos/logo.svg"),
      entry("photos/3-dusk.webp"),
    ];
    expect(folderImages(list, "photos/2-noon.JPG").map((e) => e.path)).toEqual([
      "photos/1-dawn.png",
      "photos/2-noon.JPG",
      "photos/3-dusk.webp",
    ]);
  });

  it("is empty when the folder is not listed or the open file is not one of its images", () => {
    expect(folderImages(undefined, "photos/1-dawn.png")).toEqual([]);
    expect(folderImages([entry("photos/1-dawn.png")], "photos/2-noon.png")).toEqual([]);
  });

  it("reads at most max images, a window around the open one", () => {
    const list = Array.from({ length: 40 }, (_, i) => entry(`p/${String(i).padStart(2, "0")}.png`));
    const around = folderImages(list, "p/30.png", 10).map((e) => e.path);
    expect(around).toHaveLength(10);
    expect(around).toContain("p/30.png");
    expect(around[0]).toBe("p/25.png");
    expect(folderImages(list, "p/01.png", 10)[0]?.path).toBe("p/00.png");
    expect(folderImages(list, "p/39.png", 10).at(-1)?.path).toBe("p/39.png");
  });
});
