"use client";

import type { RuntimeId, WorkSession } from "@ocw/contracts";
import { FolderClock } from "lucide-react";
import { createContext, useContext, useState } from "react";
import { Button } from "@/components/ui/button";
import { ControlChip, ControlSurface } from "./control-surface";
import { RUNTIMES } from "./meta";

const DAY = 86_400_000;
export const scratchDays = (expiresAt: string, now = Date.now()) =>
  Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / DAY));
const displayDate = (date: string) =>
  new Date(date).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
export const ScratchConversion = createContext<(() => void) | null>(null);
export function ScratchChip({ session }: { session: WorkSession }) {
  const [open, setOpen] = useState(false);
  const convert = useContext(ScratchConversion);
  if (!session.scratch) return null;
  const { expiresAt, deviceName } = session.scratch;
  const days = scratchDays(expiresAt);
  const gone = days === 0 && session.status === "archived";
  const label = gone
    ? "deleted"
    : days === 0
      ? "expires today"
      : days === 1
        ? "expires in 1 day"
        : `expires in ${days} days`;
  return (
    <ControlSurface
      testId="scratch-popover"
      title="Temporary folder"
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      className="max-w-[min(22rem,calc(100vw-1.5rem))]"
      trigger={
        <ControlChip
          data-testid="scratch-chip"
          data-days={days}
          aria-label={"Temporary folder · " + label}
          {...(days <= 2 && !gone ? { tone: "warning" as const } : {})}
          className="min-w-0 max-w-full max-md:h-11 md:h-auto md:min-h-8 md:py-1"
        >
          <FolderClock aria-hidden className="size-4 shrink-0" />
          <span className="hidden min-w-0 whitespace-normal text-left leading-tight md:inline">
            Temporary folder <span className="text-xs">· {label}</span>
          </span>
          <span className="truncate md:hidden">Temporary · {gone ? "deleted" : days + " d"}</span>
        </ControlChip>
      }
    >
      <div className="grid gap-3 px-2.5 py-2 text-[13px]">
        <p className="font-semibold max-md:hidden">Temporary folder</p>
        {gone ? (
          <p>Its temporary folder was deleted on {displayDate(expiresAt)}.</p>
        ) : (
          <>
            <p>
              This session works in a temporary folder on {deviceName}. It’s deleted on{" "}
              {displayDate(expiresAt)}, with its files. Convert it to a project to keep it.
            </p>
            {convert ? (
              <Button
                size="sm"
                className="max-lg:h-11"
                data-testid="scratch-convert"
                onClick={() => {
                  setOpen(false);
                  convert();
                }}
              >
                Convert to project
              </Button>
            ) : (
              <p className="text-muted-foreground text-xs">
                Only people who can create projects can convert it.
              </p>
            )}
          </>
        )}
      </div>
    </ControlSurface>
  );
}
type ConvertAction = { onConvert?: (() => void) | undefined };
export function ScratchExpiryStrip({
  expiresAt,
  archived = false,
  now,
  onConvert,
}: { expiresAt: string; archived?: boolean; now?: number } & ConvertAction) {
  const request = useContext(ScratchConversion);
  const convert = onConvert ?? request;
  const days = scratchDays(expiresAt, now);
  if (days > 2) return null;
  if (!days && archived)
    return (
      <p className="px-4 py-1 text-[13px] text-muted-foreground">
        Its temporary folder was deleted on {displayDate(expiresAt)}.
      </p>
    );
  return (
    <section
      data-testid="scratch-expiry"
      aria-label="Expiry"
      className="flex flex-wrap items-center justify-between gap-2 border-y border-amber-500/25 bg-amber-500/10 px-4 py-2 text-[13px] text-amber-950 dark:text-amber-100"
    >
      <p>This temporary folder is deleted on {displayDate(expiresAt)}. Convert it to a project to keep it.</p>
      {convert ? (
        <Button variant="outline" size="sm" onClick={convert} className="max-lg:h-11">
          Convert to project
        </Button>
      ) : null}
    </section>
  );
}
export function ScratchChangesState({ onConvert }: ConvertAction) {
  const request = useContext(ScratchConversion);
  const convert = onConvert ?? request;
  return (
    <div data-testid="scratch-changes" className="flex flex-col items-center gap-2 px-4 py-8 text-center">
      <span className="mb-1 rounded-lg bg-muted p-3">
        <FolderClock aria-hidden className="size-5 text-muted-foreground" />
      </span>
      <p className="font-semibold text-sm">Changes aren’t tracked in a temporary folder</p>
      <p className="text-[13px] text-muted-foreground">Convert it to a project with Git on to track them.</p>
      {convert ? (
        <Button variant="outline" size="sm" onClick={convert} className="mt-2 max-lg:h-11">
          Convert to project
        </Button>
      ) : null}
    </div>
  );
}

export function ThreadResetLine({ projectName, runtime }: { projectName: string; runtime: RuntimeId }) {
  return `Moved to «${projectName}». The next turn starts a new ${RUNTIMES[runtime].label} conversation with a summary of this one.`;
}
