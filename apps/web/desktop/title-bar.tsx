import { PRODUCT_NAME } from "@ocw/contracts";
import { ChevronDown } from "lucide-react";
import { useTheme } from "next-themes";
import { type MouseEvent, useEffect, useLayoutEffect, useState } from "react";
import { LogoMark } from "@/components/brand/logo";
import type { DesktopStatus, OcwDesktopApi } from "@/lib/desktop";
import { cn } from "@/lib/utils";
import { type AppUpdateApi, UpdateIndicator } from "./update-indicator";

/** Matches apps/desktop/src/main/window-chrome.ts `TITLE_BAR_HEIGHT` (the native window buttons' height). */
const HEIGHT = 32;

type TitleBarApi = OcwDesktopApi & AppUpdateApi;

/** The desktop bridge when this window draws its own title bar (the main window), else null: never in a browser. */
export function titleBarApi(): TitleBarApi | null {
  if (typeof window === "undefined") return null;
  const api = window.ocwDesktop;
  return api?.isDesktop && api.appUpdate && api.onAppUpdate && api.appUpdateAction
    ? (api as TitleBarApi)
    : null;
}

const DOT: Record<DesktopStatus["state"], string> = {
  online: "bg-emerald-500",
  connecting: "bg-amber-400",
  paused: "bg-amber-400",
  offline: "bg-red-500",
  needs_pairing: "bg-muted-foreground/60",
};

/**
 * A slim title bar in the sidebar's colour, like Discord's: the OCW menu (pairing, runtime, view) on the left, the
 * app update (only when there is something to do) and the runtime's state on the right, and the native minimise /
 * maximise / close buttons drawn by the system beyond them. macOS keeps its traffic lights on the left and its own
 * application menu, so the bar shows the name and the app update.
 */
export function DesktopTitleBar() {
  const [api] = useState(titleBarApi);
  const { resolvedTheme } = useTheme();
  const [status, setStatus] = useState<DesktopStatus | null>(null);

  // Before the first paint, so the page never renders a frame under the title bar.
  useLayoutEffect(() => {
    if (!api) return;
    const root = document.documentElement.style;
    root.setProperty("--ocw-title-bar", `${HEIGHT}px`);
    root.setProperty("--ocw-app-height", `calc(100dvh - ${HEIGHT}px)`);
    return () => {
      root.removeProperty("--ocw-title-bar");
      root.removeProperty("--ocw-app-height");
    };
  }, [api]);

  useEffect(() => {
    if (api?.setTitleBarTheme && (resolvedTheme === "dark" || resolvedTheme === "light"))
      api.setTitleBarTheme(resolvedTheme).catch(() => undefined);
  }, [api, resolvedTheme]);

  // The runtime's state reaches a signed-in window only; before that the bar shows the menu alone.
  useEffect(() => {
    if (!api?.showAppMenu) return;
    let live = true;
    api
      .status()
      .then((next) => live && setStatus(next))
      .catch(() => undefined);
    const stop = api.onStatus((next) => live && setStatus(next));
    return () => {
      live = false;
      stop();
    };
  }, [api]);

  if (!api) return null;

  const label = status?.pairAgain
    ? "Pair this computer again"
    : status?.state === "needs_pairing"
      ? "Pair this computer"
      : status?.label;

  if (!api.showAppMenu)
    return (
      <header
        data-testid="desktop-title-bar"
        className="app-drag relative flex h-8 shrink-0 select-none items-center justify-end border-sidebar-border border-b bg-sidebar pr-2 text-sidebar-foreground"
        // The traffic lights are at the left end, except in full screen.
        style={{ paddingLeft: "calc(env(titlebar-area-x, 0px) + 8px)" }}
      >
        <span className="-translate-x-1/2 pointer-events-none absolute left-1/2 font-medium text-[12.5px] text-muted-foreground max-[560px]:hidden">
          {PRODUCT_NAME}
        </span>
        <UpdateIndicator api={api} />
      </header>
    );

  const showAppMenu = api.showAppMenu;
  const openMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    void showAppMenu({ x: Math.max(0, Math.round(box.left)), y: Math.round(box.bottom + 4) }).catch(
      () => undefined,
    );
  };

  return (
    <header
      data-testid="desktop-title-bar"
      className="group/bar app-drag flex h-8 shrink-0 select-none items-center gap-1 border-sidebar-border border-b bg-sidebar pl-1.5 text-sidebar-foreground"
      // The system draws its window buttons over the right end; keep clear of them.
      style={{
        paddingRight: "calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 8px)",
      }}
    >
      <button
        type="button"
        aria-label="Tandem menu"
        aria-haspopup="menu"
        onClick={openMenu}
        className="app-no-drag inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <LogoMark className="size-4 rounded-[5px] shadow-none ring-0" />
        <span className="font-semibold text-[12.5px] text-foreground tracking-tight">{PRODUCT_NAME}</span>
        <ChevronDown aria-hidden className="size-3 text-muted-foreground" />
      </button>
      <div className="flex-1" />
      <UpdateIndicator api={api} />
      {status ? (
        <button
          type="button"
          onClick={openMenu}
          aria-label={label}
          title={status.deviceName ? `This device: ${status.deviceName}` : undefined}
          className="app-no-drag inline-flex h-6 min-w-0 max-w-[18rem] items-center gap-1.5 rounded-md px-2 text-muted-foreground text-xs max-[560px]:group-has-data-[slot=app-update]/bar:px-1 outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", DOT[status.state])} />
          {/* A narrow window has no room for both: the update keeps its words, the runtime its dot. */}
          <span className="truncate max-[560px]:group-has-data-[slot=app-update]/bar:hidden">{label}</span>
        </button>
      ) : null}
    </header>
  );
}
