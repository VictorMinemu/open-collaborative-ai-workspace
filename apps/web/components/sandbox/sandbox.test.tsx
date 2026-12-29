import type { Agent, SandboxStatusView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FileText, Folder } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TreeRowView } from "@/components/common/tree-row";
import { viewerTextKey } from "@/components/files/file-viewer";
import { FILE_REASONS, type FileItem, fileActions } from "@/lib/file-actions";
import type { FileLocator } from "@/lib/file-refs";
import type { FileSource } from "@/lib/file-source";
import { QuotaMeter, quotaTone } from "./quota-meter";
import { deleteTargetOf } from "./sandbox-dialogs";
import {
  type PreviewFile,
  SandboxFilePane,
  SandboxFileSheet,
  sandboxFileContext,
} from "./sandbox-file-preview";
import { presentState, SandboxStatusCard } from "./sandbox-status-card";
import { SandboxTab, sandboxTabVisible } from "./sandbox-tab";
import { checkFiles } from "./upload-dialog";

type Props = Record<string, unknown>;

/** The file source and the menu the Sandbox tab's viewer gets, recorded (07.25-33). */
const h = vi.hoisted(() => ({
  source: null as { source: unknown; adapters: Record<string, unknown>; status: string } | null,
  locators: [] as unknown[],
  seeds: [] as unknown[],
  menus: [] as Record<string, unknown>[],
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/bots/scout",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/file-sources", () => ({
  useFileSource: (locator: unknown, seed: unknown) => {
    h.locators.push(locator);
    h.seeds.push(seed);
    return h.source ?? { source: null, adapters: {}, status: "loading" };
  },
}));
// The menu's own suite covers its items; here only what the tab hands it (the trigger, ids and handlers) matters.
vi.mock("@/components/files/file-action-menu", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    FileActionMenu: (p: Props & { trigger?: ReactElement }) => {
      h.menus.push(p);
      return createElement(Fragment, null, p.trigger ?? null);
    },
  };
});
// The sheet in place (its portal renders nothing on a server).
vi.mock("@/components/ui/sheet", async () => {
  const { createElement } = await import("react");
  type P = Props & { children?: ReactNode };
  return {
    Sheet: (p: P) => (p.open ? createElement("div", { "data-sheet-root": "" }, p.children) : null),
    SheetContent: ({ children, ...p }: P) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], className: p.className },
        children,
      ),
    SheetTitle: ({ children, className }: P) => createElement("h2", { className }, children),
  };
});

/**
 * The Sandbox tab's building blocks as static markup (07.8-15; UI-SPEC §3.1, R4): the shared tree row, the status card
 * in every state with its fixed copy, the quota meter's thresholds, when the page shows the tab, and the upload
 * dialog's per-file checks. Rendered in node, no DOM.
 */

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const MIB = 1024 * 1024;

const status = (over: Partial<SandboxStatusView> = {}): SandboxStatusView => ({
  agentId: "00000000-0000-4000-8000-000000000001",
  state: "running",
  runtime: "gvisor",
  lastActiveAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  diskBytes: 1_503_238_554,
  diskQuotaBytes: 2048 * MIB,
  cpuMsToday: 12 * 60_000,
  org: { cpuMinutesToday: 140, cpuMinutesPerDay: 600 },
  limits: { cpus: 1, memoryBytes: 1024 * MIB, pids: 256, idleStopMinutes: 15 },
  packages: 2,
  teamBot: false,
  stopReason: null,
  viewerCan: { files: true, control: true },
  ...over,
});

const card = (over: Partial<SandboxStatusView> = {}, actions: "inline" | "row" = "inline") =>
  decode(
    renderToStaticMarkup(
      <SandboxStatusCard
        status={status(over)}
        bot="Scout"
        actions={actions}
        onStop={() => {}}
        onRestart={() => {}}
      />,
    ),
  );

describe("TreeRowView", () => {
  const row = (over: Partial<Parameters<typeof TreeRowView>[0]> = {}) =>
    renderToStaticMarkup(
      <TreeRowView
        level={1}
        folder={false}
        expanded={false}
        selected={false}
        tabStop={false}
        stacked={false}
        label="q3.csv, 35 B"
        icon={FileText}
        {...over}
      >
        <span>q3.csv</span>
      </TreeRowView>,
    );

  it("draws the 07.2 row: h-8 on desktop, the inset focus ring, one guide per level and no chevron for a file", () => {
    const out = row();
    expect(out).toContain('role="treeitem"');
    expect(out).toContain('aria-label="q3.csv, 35 B"');
    expect(out).toContain('tabindex="-1"');
    expect(out).toContain("h-8");
    expect(out).toContain("focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset");
    expect(out).toContain("lg:hover:bg-sidebar-accent/60");
    expect(out.match(/absolute inset-y-0 w-px bg-border/g)).toHaveLength(1);
    expect(out).toContain("padding-left:20px");
    expect(out).not.toContain("rotate-90");
  });

  it("marks the selected row with the accent background, the 2 px primary bar and aria-current", () => {
    const out = row({ selected: true, current: true, tabStop: true });
    expect(out).toContain("bg-sidebar-accent font-semibold text-sidebar-accent-foreground");
    expect(out).toContain("w-0.5 rounded-r-full bg-primary");
    expect(out).toContain('aria-current="page"');
    expect(out).toContain('tabindex="0"');
    expect(out).toContain("text-primary");
  });

  it("gives folders a chevron (turned when open) and phones 44 px rows with a 24 px box", () => {
    const open = row({ folder: true, expanded: true, icon: Folder, stacked: true, label: "reports, folder" });
    expect(open).toContain("rotate-90");
    expect(open).toContain("h-11");
    expect(open).toContain("size-6");
    expect(row({ folder: true, icon: Folder, label: "reports, folder" })).not.toContain("rotate-90");
  });

  it("draws a heading row taller and semibold, with its icon in a tile on phones", () => {
    const out = row({ heading: true, stacked: true, iconTile: true, level: 0 });
    expect(out).toContain("h-14 font-semibold");
    expect(out).toContain("flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted");
  });
});

describe("SandboxStatusCard", () => {
  it("running: the pill, gVisor, last active, packages, the three cells and Stop / Restart", () => {
    const out = card();
    expect(out).toContain('data-status="running"');
    expect(out).toContain('aria-label="Status: Running"');
    expect(out).toContain("bg-emerald-100 text-emerald-800");
    expect(out).toContain("Isolated with gVisor");
    expect(out).not.toContain("weaker isolation");
    expect(out).toContain("Last active 2 minutes ago");
    expect(out).toContain("2 packages");
    expect(out).toContain("1.4 GB of 2 GB");
    expect(out).toContain("12 min");
    expect(out).toContain("Organization: 140 of 600 min today");
    expect(out).toContain("1 CPU · 1 GB memory · 256 processes");
    expect(out).toContain("Stops after 15 min without use");
    expect(out).toContain('data-testid="sandbox-stop"');
    expect(out).toContain('data-testid="sandbox-restart"');
    expect(out).toContain('aria-label="Disk used"');
    expect(out).toContain('aria-label="CPU minutes today"');
  });

  it("says hardened (weaker isolation) unless the API reports gVisor, never more than is known", () => {
    expect(card({ runtime: "hardened-runc" })).toContain("Hardened container · weaker isolation");
    expect(card({ runtime: null })).toContain("Hardened container · weaker isolation");
  });

  it("stopped: no actions, and when it starts again", () => {
    const out = card({ state: "stopped", stopReason: "user" });
    expect(out).toContain('aria-label="Status: Stopped"');
    expect(out).toContain("Starts when Scout needs it.");
    expect(out).not.toContain('data-testid="sandbox-stop"');
  });

  it("disk full: the red blocking notice with the numbers, no actions", () => {
    const out = card({ state: "disk_full", stopReason: "disk_full", diskBytes: 2048 * MIB });
    expect(out).toContain('aria-label="Status: Disk full"');
    expect(out).toContain(
      "The sandbox is full (2 GB of 2 GB). Scout can't write files or run commands until you delete some.",
    );
    expect(out).toContain("border-red-200 bg-red-50 text-red-800");
    expect(out).not.toContain('data-testid="sandbox-restart"');
  });

  it("stopped by an admin, unavailable and not started yet each show their sentence", () => {
    const killed = card({ state: "killed", stopReason: "kill_switch" });
    expect(killed).toContain('aria-label="Status: Stopped by an admin"');
    expect(killed).toContain("An admin stopped all sandboxes. Files are kept.");
    const down = card({ state: "unavailable", stopReason: "service_down" });
    expect(down).toContain('aria-label="Status: Unavailable"');
    expect(down).toContain(
      "The sandbox service isn't reachable. Ask an admin to check Settings › Sandbox & Browser.",
    );
    expect(down).not.toContain('data-testid="sandbox-isolation"');
    const absent = card({ state: "absent", runtime: null, lastActiveAt: null });
    expect(absent).toContain('aria-label="Status: Not started yet"');
    expect(absent).toContain("No sandbox yet. It's created the first time Scout needs it.");
    expect(absent).toContain("own isolated computer, where it creates files and runs programs");
    // Nothing runs yet: no isolation is claimed.
    expect(absent).not.toContain('data-testid="sandbox-isolation"');
  });

  it("switched off: says by whom and where to turn it on, and offers no Stop or Restart", () => {
    const bot = card({ blocked: "bot_off" });
    expect(bot).toContain("The sandbox is turned off for Scout. Turn it on in its settings. Files are kept.");
    expect(bot).not.toContain('data-testid="sandbox-restart"');
    expect(card({ state: "stopped", blocked: "org_off" })).toContain(
      "Sandboxes are off in your organization. An admin can turn them on in Settings › Sandbox & Browser.",
    );
  });

  it("a stop reason names the stronger cause of a stopped sandbox", () => {
    expect(presentState({ state: "stopped", stopReason: "kill_switch" })).toBe("killed");
    expect(presentState({ state: "stopped", stopReason: "disk_full" })).toBe("disk_full");
    expect(presentState({ state: "stopped", stopReason: "idle" })).toBe("stopped");
  });

  it("shows the team-bot notice for team bots only", () => {
    const line =
      "Everyone who can use Scout works with these files. Files you upload are visible to its other conversations.";
    expect(card({ teamBot: true })).toContain(line);
    expect(card({ teamBot: false })).not.toContain(line);
  });

  it("puts Stop and Restart in their own 44 px row on phones", () => {
    const out = card({}, "row");
    expect(out).toMatch(/data-testid="sandbox-restart"[^>]*class="[^"]*h-11 flex-1/);
  });
});

describe("SandboxTab while the service fails (2026-12-28, point 8)", () => {
  const agent = { id: "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f", name: "Scout", status: "ready" } as Agent;
  type StatusQuery = Parameters<typeof SandboxTab>[0]["status"];
  const tab = (q: Record<string, unknown>) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SandboxTab
          agent={agent}
          status={{ errorUpdateCount: 1, refetch: vi.fn(), ...q } as unknown as StatusQuery}
        />
      </QueryClientProvider>,
    );

  it("keeps the tab when a refresh of the status fails", () => {
    const html = tab({ data: status(), isError: true, isPending: false, error: new Error("down") });
    expect(html).toContain('data-testid="sandbox-status"');
    expect(html).not.toContain('data-testid="sandbox-error"');
  });

  it("a status that never arrived stays an error while it is read again", () => {
    for (const again of [false, true]) {
      const html = tab({
        data: undefined,
        isError: !again,
        isPending: again,
        error: again ? null : new Error("down"),
      });
      expect(html).toContain('data-testid="sandbox-error"');
      expect(html).toContain("own isolated computer, where it creates files and runs programs");
    }
  });
});

describe("QuotaMeter", () => {
  const tone = (used: number) =>
    renderToStaticMarkup(<QuotaMeter used={used} max={100} label="Disk used" />).match(
      /data-tone="(\w+)"/,
    )?.[1];

  it("is primary below 80 %, amber from 80 % and destructive at the cap", () => {
    expect(tone(79)).toBe("ok");
    expect(tone(80)).toBe("warn");
    expect(tone(100)).toBe("full");
    expect(renderToStaticMarkup(<QuotaMeter used={79} max={100} label="x" />)).toContain("bg-primary");
    expect(renderToStaticMarkup(<QuotaMeter used={80} max={100} label="x" />)).toContain("bg-amber-500");
    expect(renderToStaticMarkup(<QuotaMeter used={100} max={100} label="x" />)).toContain("bg-destructive");
    expect(quotaTone(0, 0)).toBe("full");
  });

  it("has progressbar semantics with its values", () => {
    const out = renderToStaticMarkup(<QuotaMeter used={40} max={100} label="Disk used" />);
    expect(out).toContain('role="progressbar"');
    expect(out).toContain('aria-valuenow="40"');
    expect(out).toContain('aria-valuemax="100"');
  });
});

describe("sandboxTabVisible", () => {
  const ok = (state: SandboxStatusView["state"]) => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: status({ state }),
  });
  const pending = { isSuccess: false, isPending: true, isError: false, data: undefined };

  it("shows the tab once the status answered, and hides it on the refusal", () => {
    expect(
      sandboxTabVisible({
        asked: false,
        status: ok("running"),
        refused: false,
        orgOff: false,
        capsSettled: true,
      }),
    ).toBe(true);
    expect(
      sandboxTabVisible({ asked: true, status: pending, refused: true, orgOff: false, capsSettled: true }),
    ).toBe(false);
  });

  it("keeps a deep link's tab while loading, and hides a never-started sandbox while the organization is off", () => {
    expect(
      sandboxTabVisible({ asked: true, status: pending, refused: false, orgOff: false, capsSettled: false }),
    ).toBe(true);
    expect(
      sandboxTabVisible({ asked: false, status: pending, refused: false, orgOff: false, capsSettled: false }),
    ).toBe(false);
    expect(
      sandboxTabVisible({
        asked: true,
        status: ok("absent"),
        refused: false,
        orgOff: true,
        capsSettled: true,
      }),
    ).toBe(false);
    expect(
      sandboxTabVisible({
        asked: false,
        status: ok("stopped"),
        refused: false,
        orgOff: true,
        capsSettled: true,
      }),
    ).toBe(true);
  });

  it("a failed refresh does not take the tab away", () => {
    const stale = { ...ok("running"), isSuccess: false, isError: true };
    expect(
      sandboxTabVisible({ asked: false, status: stale, refused: false, orgOff: false, capsSettled: true }),
    ).toBe(true);
  });
});

describe("checkFiles (upload dialog)", () => {
  const file = (name: string, size: number): File =>
    Object.defineProperty(new File([], name), "size", { value: size });

  it("flags a name with a slash or a leading .., files over 50 MB, no room left, and existing names", () => {
    const states = checkFiles(
      [
        file("..env", 10),
        file("big.bin", 51 * MIB),
        file("q3.csv", 10),
        file("new.csv", 10),
        file("huge.csv", 5 * MIB),
      ],
      new Set(["q3.csv"]),
      1 * MIB,
    );
    expect(states[0]).toEqual({ kind: "error", message: "Names can't contain / or start with .." });
    expect(states[1]).toEqual({ kind: "error", message: "Over 50 MB" });
    expect(states[2]).toEqual({ kind: "conflict" });
    expect(states[3]).toEqual({ kind: "ready" });
    expect(states[4]?.kind).toBe("error");
    expect(states[4] && "message" in states[4] ? states[4].message : "").toMatch(
      /^Not enough space \(.+ free\)$/,
    );
  });
});

describe("SandboxFilePane on the shared viewer", () => {
  const SCOUT = "0e4b6f9a-1c2d-4e3f-8a5b-6c7d8e9f0a1b";
  const agent = { id: SCOUT, name: "Scout", enabled: true };
  const file = (path: string): PreviewFile => ({
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
    size: 48,
    modifiedAt: "2026-12-11T08:00:00.000Z",
  });

  const itemOf = (path: string, personal: boolean, over: Partial<FileItem> = {}): FileItem => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const locator: FileLocator = { root: "sandbox", agentId: SCOUT, ref: path };
    return {
      locator,
      name,
      size: 48,
      contentType: "text/plain",
      viewerKind: "markdown",
      version: "a".repeat(64),
      location: ["Sandbox", "reports"],
      editable: true,
      canChange: true,
      readOnly: false,
      agent: { id: SCOUT, name: "Scout", personal, enabled: true },
      ...over,
    };
  };

  const ready = (it: FileItem) => {
    const source: FileSource = {
      item: it,
      readText: vi.fn(async () => ({ text: "# Q3 summary", version: it.version })),
      readBytes: vi.fn(async () => new Blob(["x"])),
    };
    h.source = { source, adapters: {}, status: "ready" };
    return source;
  };

  const markup = (node: ReactElement, it?: FileItem) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (it) client.setQueryData(viewerTextKey(it.locator), { text: "# Q3 summary\n", version: it.version });
    return decode(renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  };

  const pane = (path: string, onDelete = vi.fn()) => (
    <SandboxFilePane
      agent={agent}
      file={file(path)}
      focusHeading={false}
      downloading={false}
      onDownload={() => {}}
      onDelete={onDelete}
    />
  );

  beforeEach(() => {
    h.source = null;
    h.locators.length = 0;
    h.seeds.length = 0;
    h.menus.length = 0;
  });

  it("renders reports/summary.md in the shared viewer: Markdown, the visible Download, Delete only in the menu", () => {
    const it = itemOf("reports/summary.md", true);
    ready(it);
    const out = markup(pane("reports/summary.md"), it);
    expect(out).toContain('data-testid="sandbox-file-pane"');
    expect(out).toContain('data-testid="sandbox-preview"');
    expect(out).toContain('data-testid="file-viewer"');
    expect(out).toContain('data-host="sandbox-tab"');
    expect(out).toContain('data-type="markdown"');
    expect(out).toContain('data-testid="sandbox-download"');
    expect(out).toContain('data-testid="file-viewer-menu"');
    // No standalone delete icon button outside the menu.
    expect(out).not.toContain('data-testid="sandbox-delete"');
    expect(out).not.toContain("Delete summary.md");
    // The viewer's own Download is not shown twice in this host.
    expect(out).not.toContain('data-testid="file-download"');
    expect(h.locators[0]).toEqual({ root: "sandbox", agentId: SCOUT, ref: "reports/summary.md" });
    expect(h.seeds[0]).toEqual({ agent });
  });

  it("the menu's Delete keeps sandbox-delete and opens the tab's own delete dialog", () => {
    const it = itemOf("reports/q3.csv", true, { viewerKind: "text" });
    ready(it);
    const onDelete = vi.fn();
    markup(pane("reports/q3.csv", onDelete), it);
    const menu = h.menus.at(-1) as {
      ctx: { host: string; inViewer: boolean };
      testIds: Record<string, string>;
      handlers: Record<string, () => void>;
    };
    expect(menu.ctx.host).toBe("sandbox-tab");
    expect(menu.ctx.inViewer).toBe(true);
    expect(menu.testIds.delete).toBe("sandbox-delete");
    menu.handlers.delete?.();
    expect(onDelete).toHaveBeenCalledWith({ path: "reports/q3.csv", name: "q3.csv", folder: false });
  });

  it("the sheet keeps its wrapper, the viewer in host sandbox-tab and the visible Download", () => {
    const it = itemOf("reports/summary.md", true);
    ready(it);
    const out = markup(
      <SandboxFileSheet
        agent={agent}
        file={file("reports/summary.md")}
        downloading={false}
        onDownload={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
      it,
    );
    expect(out).toContain('data-testid="sandbox-file-sheet"');
    expect(out).toContain('data-testid="sandbox-preview"');
    expect(out).toContain('data-host="sandbox-tab"');
    expect(out).toContain('data-testid="sandbox-download"');
    expect(out).toContain('aria-label="Close file"');
    expect(out).not.toContain('data-testid="sandbox-delete"');
  });

  it("Ask only for the viewer's personal agent; a team bot's menu says why", () => {
    const own = itemOf("reports/summary.md", true);
    ready(own);
    expect(markup(pane("reports/summary.md"), own)).toContain('data-testid="ask-input"');

    const team = itemOf("reports/summary.md", false);
    ready(team);
    expect(markup(pane("reports/summary.md"), team)).not.toContain('data-testid="ask-input"');
    const ctx = sandboxFileContext({ windows: true, memoryOn: true, hasPersonalAgent: true });
    expect(fileActions(team, ctx).find((a) => a.id === "ask")).toEqual({
      id: "ask",
      enabled: false,
      reason: FILE_REASONS.askNotOwn,
    });
  });

  it("text files are editable only when the source allows it (viewerCan.files)", () => {
    const it = itemOf("reports/q3.csv", true, { viewerKind: "text" });
    const source = ready(it);
    h.source = {
      source,
      adapters: { edit: { key: "k", secrets: "warn", read: vi.fn(), write: vi.fn() } },
      status: "ready",
    };
    expect(markup(pane("reports/q3.csv"), it)).toContain('data-testid="file-mode-edit"');
    const readOnly = itemOf("reports/q3.csv", true, { viewerKind: "text", editable: false, readOnly: true });
    h.source = { source: { ...source, item: readOnly }, adapters: {}, status: "ready" };
    expect(markup(pane("reports/q3.csv"), readOnly)).not.toContain('data-testid="file-mode-edit"');
  });

  it("deleteTargetOf: a file maps to the delete target the tab already builds for its path", () => {
    expect(deleteTargetOf(itemOf("reports/q3.csv", false))).toEqual({
      path: "reports/q3.csv",
      name: "q3.csv",
      folder: false,
    });
  });
});
