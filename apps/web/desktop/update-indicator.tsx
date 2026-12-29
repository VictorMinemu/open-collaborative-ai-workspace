import { ArrowDownToLine, RotateCw, TriangleAlert } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopAppUpdate, DesktopAppUpdateAction, OcwDesktopApi } from "@/lib/desktop";
import { cn } from "@/lib/utils";

export type AppUpdateApi = Required<Pick<OcwDesktopApi, "appUpdate" | "onAppUpdate" | "appUpdateAction">>;

/** "4:32" in the last ten minutes, "58 min" before, null once it is due. */
export function remainingText(ms: number): string | null {
  if (ms <= 0) return null;
  const seconds = Math.ceil(ms / 1000);
  if (seconds > 600) return `${Math.ceil(seconds / 60)} min`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * ADR-0162: the app update in the title bar, only while there is something to do. The main process decides every word
 * and action; this draws them and sends back the one that was clicked.
 */
export function UpdateIndicator({ api }: { api: AppUpdateApi }) {
  const [update, setUpdate] = useState<DesktopAppUpdate | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    let live = true;
    let told = false;
    const stop = api.onAppUpdate((next) => {
      told = true;
      if (live) setUpdate(next);
    });
    api
      .appUpdate()
      .then((next) => live && !told && setUpdate(next))
      .catch(() => undefined);
    return () => {
      live = false;
      stop();
    };
  }, [api]);

  const restartAt = update?.restartAt;
  useEffect(() => {
    if (!restartAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [restartAt]);

  return (
    <>
      {/* One polite sentence per state: never the percentage or the countdown. */}
      <span role="status" className="sr-only">
        {update ? update.label : ""}
      </span>
      {update ? (
        <TooltipProvider delay={400}>
          <UpdatePill
            update={update}
            now={now}
            onAction={(action) => void api.appUpdateAction(action).catch(() => undefined)}
          />
        </TooltipProvider>
      ) : null}
    </>
  );
}

const TONE: Record<DesktopAppUpdate["tone"], string> = {
  info: "bg-primary/12 text-primary",
  progress: "text-muted-foreground",
  attention: "bg-warning/20 text-foreground",
  problem: "bg-destructive/10 text-destructive",
};
const HOVER: Record<DesktopAppUpdate["tone"], string> = {
  info: "hover:bg-primary/20",
  progress: "hover:bg-sidebar-accent",
  attention: "hover:bg-warning/30",
  problem: "hover:bg-destructive/15",
};
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

export function UpdatePill({
  update,
  now,
  onAction,
}: {
  update: DesktopAppUpdate;
  now: number;
  onAction: (action: DesktopAppUpdateAction) => void;
}) {
  const { tone, label, detail, primary, secondary, choose } = update;
  const left = update.restartAt ? remainingText(update.restartAt - now) : null;
  const pill = cn(
    "app-no-drag inline-flex h-6 min-w-0 items-center gap-1.5 rounded-md px-2 font-medium text-xs transition-colors",
    TONE[tone],
    left && "max-[560px]:shrink-0",
  );
  const face = (
    <>
      <PillIcon update={update} />
      {/* A narrow window keeps the time and drops the words before it. */}
      <span className={cn("truncate", left && "max-[560px]:hidden")}>
        {label}
        {left ? " · restarts in" : ""}
      </span>
      {left ? <span className="shrink-0 tabular-nums">{left}</span> : null}
      {update.percent !== undefined ? (
        <span className="shrink-0 tabular-nums">{`${update.percent}%`}</span>
      ) : null}
    </>
  );

  if (choose)
    return (
      <Popover>
        <PopoverTrigger
          data-testid="app-update"
          data-slot="app-update"
          aria-label={`${label}. ${detail}`}
          className={cn(pill, HOVER[tone], FOCUS)}
        >
          {face}
        </PopoverTrigger>
        <PopoverContent align="end" className="app-no-drag w-72 p-3" data-testid="app-update-panel">
          <PopoverTitle className="font-medium text-sm">{label}</PopoverTitle>
          <p className="mt-1 text-muted-foreground text-xs leading-relaxed">{detail}</p>
          <div className="mt-3 flex gap-2">
            {[primary, secondary].map((button, i) =>
              button ? (
                <PopoverClose
                  key={button.action}
                  render={<Button size="sm" variant={i === 0 ? "default" : "outline"} />}
                  onClick={() => onAction(button.action)}
                >
                  {button.label}
                </PopoverClose>
              ) : null,
            )}
          </div>
        </PopoverContent>
      </Popover>
    );

  const hint = (
    <>
      {detail}
      {primary ? (
        <span className="block opacity-70">{`Click to ${primary.label.charAt(0).toLowerCase()}${primary.label.slice(1)}`}</span>
      ) : null}
    </>
  );
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <Tooltip side="bottom" className="max-w-64" content={hint}>
        {primary ? (
          <button
            type="button"
            data-testid="app-update"
            data-slot="app-update"
            aria-label={`${label}. ${detail} ${primary.label}`}
            className={cn(pill, HOVER[tone], FOCUS)}
            onClick={() => onAction(primary.action)}
          >
            {face}
          </button>
        ) : (
          <span data-testid="app-update" data-slot="app-update" className={pill}>
            {face}
          </span>
        )}
      </Tooltip>
      {secondary ? (
        <button
          type="button"
          data-testid="app-update-secondary"
          onClick={() => onAction(secondary.action)}
          className={cn(
            "app-no-drag inline-flex h-6 shrink-0 items-center rounded-md px-2 text-muted-foreground text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground",
            FOCUS,
          )}
        >
          {secondary.label}
        </button>
      ) : null}
    </div>
  );
}

function PillIcon({ update }: { update: DesktopAppUpdate }) {
  if (update.percent !== undefined) return <Ring percent={update.percent} label={update.label} />;
  if (update.tone === "progress") return <Spinner className="size-3 shrink-0" />;
  const icon: ComponentProps<"svg"> = { "aria-hidden": true, className: "size-3 shrink-0" };
  if (update.tone === "problem") return <TriangleAlert {...icon} />;
  return update.primary?.action === "restart" ? <RotateCw {...icon} /> : <ArrowDownToLine {...icon} />;
}

function Ring({ percent, label }: { percent: number; label: string }) {
  return (
    <svg
      viewBox="0 0 12 12"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="-rotate-90 size-3 shrink-0"
      fill="none"
      strokeWidth="2"
    >
      <circle cx="6" cy="6" r="5" className="stroke-current opacity-25" />
      <circle
        cx="6"
        cy="6"
        r="5"
        pathLength={100}
        strokeDasharray={`${percent} 100`}
        className="stroke-primary transition-[stroke-dasharray] duration-300"
      />
    </svg>
  );
}
