"use client";

import type { Device } from "@ocw/contracts";
import { FolderPlus, ShieldCheck } from "lucide-react";
import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { cn, relativeTime } from "@/lib/utils";
import { DEVICE_PROJECT_CREATE_TOASTS, useSetDeviceProjectCreate } from "@/lib/workzone-queries";

/** The fixed words of the New projects fact (UI-SPEC § 6 and the Copywriting Contract's Devices row). */
export const DEVICE_PROJECTS_COPY = {
  title: "New projects",
  label: "Members can create projects here",
  switchName: (device: string) => `Members can create projects on ${device}`,
  setUp: "Projects folder: set up",
  notSetUpServer: "Projects folder: not set up. Set it on the server:",
  serverCommand: "ocw-runtime projects-root <folder>",
  notSetUpDesktop: "Projects folder: not set up. Choose it in the desktop app › Runtime › Projects folder.",
  disabledReason: "Set up a projects folder first",
  tooOld: "Update the runtime on this device to create projects from the web.",
  explanation: "Members create project folders here from the web. Paths never leave this device.",
  on: "On",
  off: "Off",
  toastOn: DEVICE_PROJECT_CREATE_TOASTS.on,
  toastOff: DEVICE_PROJECT_CREATE_TOASTS.off,
  failed: DEVICE_PROJECT_CREATE_TOASTS.failed,
} as const;

/**
 * Settings › Devices › New projects (07.22-19, D-04, UI-SPEC § 6): whether members can create project folders on this
 * device, in the Full access row's anatomy. The API reports only booleans (a projects folder is set up or not), so no
 * folder can ever be shown (principle 7). `canChange` = the device owner or a Work Zone admin; the API decides again.
 * Absent on an API that does not report the capability yet.
 */
export function DeviceProjectsFact({ device: d, canChange }: { device: Device; canChange: boolean }) {
  const reasonId = useId();
  const save = useSetDeviceProjectCreate();
  const pc = d.projectCreate;
  if (pc === undefined) return null;

  const supported = pc?.supported === true;
  const rootConfigured = supported && pc?.rootConfigured === true;
  const on = rootConfigured && pc?.enabled === true;
  const asOf = d.status !== "online" && d.lastSeenAt ? ` · as of ${relativeTime(d.lastSeenAt)}` : "";

  return (
    <div className="flex items-start gap-2.5" data-testid="device-projects" data-enabled={on}>
      <span
        data-testid="device-projects-icon"
        className={cn(
          "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5",
          // Never amber: whether members may create projects here is not a risk flag.
          on ? "bg-brand-soft text-brand-soft-foreground" : "bg-muted text-muted-foreground",
        )}
      >
        <FolderPlus aria-hidden />
      </span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <div className="flex items-start justify-between gap-3">
          <div className="grid min-w-0 gap-0.5">
            <p className="font-medium text-sm">{DEVICE_PROJECTS_COPY.title}</p>
            {supported ? <p className="text-sm">{DEVICE_PROJECTS_COPY.label}</p> : null}
          </div>
          {supported ? (
            canChange ? (
              <Switch
                checked={on}
                disabled={!rootConfigured || save.isPending}
                onCheckedChange={(enabled) => save.mutate({ id: d.id, name: d.name, enabled })}
                aria-label={DEVICE_PROJECTS_COPY.switchName(d.name)}
                aria-describedby={rootConfigured ? undefined : reasonId}
                data-testid="device-projects-switch"
                className="mt-0.5 max-md:after:absolute max-md:after:-inset-3 max-md:after:content-['']"
              />
            ) : (
              <Badge variant={on ? "brand" : "outline"} data-testid="device-projects-state">
                {on ? DEVICE_PROJECTS_COPY.on : DEVICE_PROJECTS_COPY.off}
              </Badge>
            )
          ) : null}
        </div>
        {!supported ? (
          <p className="text-[13px]">
            {DEVICE_PROJECTS_COPY.tooOld}
            {asOf}
          </p>
        ) : rootConfigured ? (
          <p className="flex flex-wrap items-center gap-1 text-[13px]">
            <ShieldCheck aria-hidden className="size-3 text-success-text" />
            {DEVICE_PROJECTS_COPY.setUp}
            {asOf}
          </p>
        ) : (
          <>
            <p className="text-[13px]">
              {d.hostKind === "desktop" ? (
                DEVICE_PROJECTS_COPY.notSetUpDesktop
              ) : (
                <>
                  {DEVICE_PROJECTS_COPY.notSetUpServer}{" "}
                  <code className="whitespace-nowrap rounded bg-muted px-1 py-0.5 font-mono text-[12px]">
                    {DEVICE_PROJECTS_COPY.serverCommand}
                  </code>
                </>
              )}
              {asOf}
            </p>
            {canChange ? (
              <p id={reasonId} className="text-[13px] text-muted-foreground">
                {DEVICE_PROJECTS_COPY.disabledReason}
              </p>
            ) : null}
          </>
        )}
        {supported ? (
          <p className="text-muted-foreground text-xs">{DEVICE_PROJECTS_COPY.explanation}</p>
        ) : null}
      </div>
    </div>
  );
}
