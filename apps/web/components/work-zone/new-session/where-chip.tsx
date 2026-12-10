"use client";

import type { Device, Project } from "@ocw/contracts";
import { Check, Laptop, Server } from "lucide-react";
import { useState } from "react";
import { ControlChip, ControlSurface, SurfaceList, SurfaceOption } from "../control-surface";
import { OnlineDot } from "../meta";
import { CHIP_CLASS, CHIP_LABEL_CLASS, ChipTail, openOnArrowDown } from "./folder-chip";
import { deviceLabel, type WhereOption, whereCaption, whereOptions, whereSingleNote } from "./model";

type DeviceRef = Pick<Device, "id" | "ownerUserId" | "hostKind" | "lastSeenAt">;

/**
 * The Where it runs surface (UI-SPEC § 1.4): the devices holding a folder of the chosen folder's team project; picking
 * one switches to that device's folder. With one option it explains in one line instead of looking disabled (U-2).
 */
export function WhereSurfaceBody({
  options,
  onSelect,
  now,
}: {
  options: readonly WhereOption[];
  /** The folder of the picked device. */
  onSelect: (folderId: string) => void;
  /** For the "last seen" captions; defaults to the current time. */
  now?: number | undefined;
}) {
  const only = options.length === 1 ? options[0] : undefined;
  return (
    <div role="group" aria-label="Where it runs" className="grid gap-0.5">
      <SurfaceList label="Where it runs">
        {options.map((o) => {
          const Icon = o.kind === "server" ? Server : Laptop;
          return (
            <SurfaceOption
              key={o.deviceId}
              data-testid="where-option"
              data-device-id={o.deviceId}
              selected={o.selected}
              onSelect={() => onSelect(o.folderId)}
              className="max-md:min-h-11"
              secondary={
                <span className="flex min-w-0 items-center gap-1.5">
                  <OnlineDot online={o.online} className="size-1.5" />
                  <span className="min-w-0 truncate">{whereCaption(o, now)}</span>
                </span>
              }
            >
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate">{o.label}</span>
              {o.selected ? <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" /> : null}
            </SurfaceOption>
          );
        })}
      </SurfaceList>
      {only ? (
        <p className="px-2.5 pt-1 pb-1.5 text-[12px] text-muted-foreground leading-snug">
          {whereSingleNote(only.label)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The Where it runs chip (UI-SPEC § 1.4): "My computer" for the viewer's own desktop device, else the device's name,
 * with whether it is online in its accessible name. It always opens (N3).
 */
export function WhereChip({
  folder,
  folders,
  devices,
  meId,
  onSelect,
  error,
}: {
  folder: Project;
  folders: readonly Project[];
  devices: readonly DeviceRef[];
  meId: string | undefined;
  /** The folder of the picked device (same team project). */
  onSelect: (folderId: string) => void;
  /** Why it can't start here (the footer blocker), shown as the error mark. */
  error?: string | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const label = deviceLabel(folder, devices, meId);
  const server = devices.find((d) => d.id === folder.deviceId)?.hostKind === "service";
  const Icon = server ? Server : Laptop;
  return (
    <ControlSurface
      title="Where it runs"
      testId="surface-where"
      side="bottom"
      open={open}
      onOpenChange={setOpen}
      className="w-[20rem] max-w-[calc(100vw-1.5rem)]"
      trigger={
        <ControlChip
          data-testid="chip-where"
          aria-haspopup="dialog"
          className={CHIP_CLASS}
          onKeyDown={openOnArrowDown(open, setOpen, "surface-where")}
        >
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span className={CHIP_LABEL_CLASS}>
            <span className="sr-only">Where it runs: </span>
            {label}
          </span>
          <span className="sr-only">, {folder.deviceOnline ? "Online" : "Offline"}</span>
          <ChipTail error={error} />
        </ControlChip>
      }
    >
      <WhereSurfaceBody
        options={whereOptions(folder, folders, devices, meId)}
        onSelect={(id) => {
          onSelect(id);
          setOpen(false);
        }}
      />
    </ControlSurface>
  );
}
