import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopAppUpdate, OcwDesktopApi } from "@/lib/desktop";
import { DesktopTitleBar, titleBarApi } from "./title-bar";
import { remainingText, UpdatePill } from "./update-indicator";

/** ADR-0162: the app update in the drawn title bar. Static markup in node; the words come from the main process. */

const NOW = 1_800_000_000_000;

const render = (update: DesktopAppUpdate) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <UpdatePill update={update} now={NOW} onAction={() => {}} />
    </TooltipProvider>,
  );
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const buttons = (html: string) => html.match(/<button\b/g)?.length ?? 0;

const available: DesktopAppUpdate = {
  tone: "info",
  label: "Update available",
  detail: "v0.8.1 is out.",
  primary: { action: "check", label: "Download v0.8.1" },
};

describe("the update pill", () => {
  it("one button whose name says what the click does, outside the window's drag area", () => {
    const html = render(available);
    expect(buttons(html)).toBe(1);
    expect(html).toContain('aria-label="Update available. v0.8.1 is out. Download v0.8.1"');
    expect(html).toContain("app-no-drag");
    expect(text(html)).toContain("Update available");
  });

  it("a download shows its percentage and cannot be clicked", () => {
    const html = render({
      tone: "progress",
      label: "Downloading update",
      detail: "Downloading v0.8.1… 42%",
      percent: 42,
    });
    expect(buttons(html)).toBe(0);
    expect(text(html)).toContain("42%");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="42"');
  });

  it("a required update counts down and offers Later beside it", () => {
    const html = render({
      tone: "attention",
      label: "Required update",
      detail: "v0.8.1 is a required update. Tandem restarts once no session is running.",
      restartAt: NOW + 272_000,
      primary: { action: "restart", label: "Restart now" },
      secondary: { action: "postpone", label: "Later" },
    });
    expect(buttons(html)).toBe(2);
    expect(text(html)).toContain("restarts in 4:32");
    expect(text(html)).toContain("Later");
  });

  it("waiting for a session can be cancelled, not hurried", () => {
    const html = render({
      tone: "progress",
      label: "Restarting when 2 sessions finish",
      detail: "Tandem restarts after that. New prompts wait until then.",
      secondary: { action: "cancelWait", label: "Cancel" },
    });
    expect(buttons(html)).toBe(1);
    expect(text(html)).toContain("Restarting when 2 sessions finish");
    expect(text(html)).toContain("Cancel");
  });

  it("two alternatives open a small panel instead of running the first one", () => {
    const html = render({
      tone: "problem",
      label: "Update failed",
      detail: "The update could not be downloaded.",
      choose: true,
      primary: { action: "check", label: "Try again" },
      secondary: { action: "openRelease", label: "Download" },
    });
    expect(buttons(html)).toBe(1);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-label="Update failed. The update could not be downloaded."');
  });
});

describe("remainingText", () => {
  it("a refused required restart keeps its countdown, and the click opens the reason", () => {
    const html = render({
      tone: "problem",
      label: "Update not installed",
      detail: "The runtime did not answer, so Tandem did not restart.",
      restartAt: NOW + 272_000,
      choose: true,
      primary: { action: "restart", label: "Try again" },
      secondary: { action: "postpone", label: "Later" },
    });
    expect(buttons(html)).toBe(1);
    expect(text(html)).toBe("Update not installed · restarts in 4:32");
  });

  it("minutes and seconds near the end, whole minutes before, nothing once it is due", () => {
    expect(remainingText(272_000)).toBe("4:32");
    expect(remainingText(59_001)).toBe("1:00");
    expect(remainingText(5_000)).toBe("0:05");
    expect(remainingText(57 * 60_000 + 1)).toBe("58 min");
    expect(remainingText(0)).toBeNull();
    expect(remainingText(-1)).toBeNull();
  });
});

describe("the title bar", () => {
  afterEach(() => vi.unstubAllGlobals());

  const update = {
    isDesktop: true,
    appUpdate: async () => null,
    onAppUpdate: () => () => {},
    appUpdateAction: async () => {},
    status: async () => null,
    onStatus: () => () => {},
  };
  const show = (api: unknown) => {
    vi.stubGlobal("window", { ocwDesktop: api as OcwDesktopApi });
    return renderToStaticMarkup(<DesktopTitleBar />);
  };

  it("a browser draws none, and neither does a detached window", () => {
    expect(show(undefined)).toBe("");
    expect(titleBarApi()).toBeNull();
    expect(show({ isDesktop: true, status: update.status, onStatus: update.onStatus })).toBe("");
  });

  it("macOS has a bar without the Tandem menu; Windows and Linux keep it", () => {
    const mac = show({ ...update, platform: "darwin" });
    expect(mac).toContain('data-testid="desktop-title-bar"');
    expect(mac).not.toContain("Tandem menu");
    const windows = show({
      ...update,
      platform: "win32",
      showAppMenu: async () => {},
      setTitleBarTheme: async () => {},
    });
    expect(windows).toContain("Tandem menu");
  });
});
