"use client";

import { Folder, FolderOpen, FolderPlus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useDesktop } from "@/lib/desktop";
import { cn } from "@/lib/utils";
import { onRadioGroupKeyDown, RowCheck, radioRowClass } from "../../new-session-sections";
import { FolderBrowser } from "./folder-browser";
import { type ChosenFolder, foldersUpdateHint, pickedFolderError } from "./model";

const CHOOSE_ID = "project-folder-choose";

/**
 * Folder (ADR-0128), on one of the viewer's own computers: OCW creates a new one (the default), or the project uses one
 * that already exists there. In the desktop app of that same computer the system's folder picker opens; anywhere else
 * (the web, a phone, another computer) the person looks through that computer's folders here.
 */
export function FolderChoice({
  deviceId,
  device,
  supported,
  existing,
  folder,
  error,
  disabled = false,
  onExistingChange,
  onFolderChange,
  onError,
}: {
  deviceId: string;
  /** The device's name, for its sentences. */
  device: string;
  /** Its runtime can offer its folders; otherwise only why not. */
  supported: boolean;
  existing: boolean;
  folder: ChosenFolder | null;
  error?: string | undefined;
  disabled?: boolean;
  onExistingChange: (existing: boolean) => void;
  onFolderChange: (folder: ChosenFolder | null) => void;
  onError: (error: string | undefined) => void;
}) {
  const desktop = useDesktop();
  const [picking, setPicking] = useState(false);
  // The desktop app said this is another computer: look through its folders instead.
  const [elsewhere, setElsewhere] = useState(false);
  const native = !!desktop?.chooseProjectFolder && !elsewhere;

  if (!supported) {
    return (
      <p data-testid="new-project-folders-update" className="text-[12px] text-muted-foreground">
        {foldersUpdateHint(device)}
      </p>
    );
  }

  const pick = async () => {
    if (!desktop?.chooseProjectFolder) return;
    onError(undefined);
    setPicking(true);
    const result = await desktop
      .chooseProjectFolder(deviceId)
      .catch(() => ({ ok: false, reason: "failed" }) as const);
    setPicking(false);
    if (result.ok) {
      onFolderChange({ id: result.folder, name: result.name });
      return;
    }
    if (result.reason === "other_device") {
      setElsewhere(true);
      onFolderChange(null);
      return;
    }
    const text = pickedFolderError(result.reason, device);
    if (text) onError(text);
  };

  const options = [
    { existing: false, label: "Create a new folder", Icon: FolderPlus },
    { existing: true, label: "Use a folder I already have", Icon: FolderOpen },
  ];
  return (
    <div className="grid gap-2">
      <p data-slot="label" className="font-medium text-[13px] text-foreground leading-none">
        Folder
      </p>
      <div
        role="radiogroup"
        aria-label="Folder"
        data-testid="new-project-folder"
        onKeyDown={onRadioGroupKeyDown}
        className="divide-y overflow-hidden rounded-lg border bg-card"
      >
        {options.map(({ existing: value, label, Icon }) => {
          const checked = value === existing;
          return (
            <button
              key={label}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              disabled={disabled}
              data-testid={value ? "new-project-folder-existing" : "new-project-folder-new"}
              onClick={() => onExistingChange(value)}
              className={radioRowClass}
            >
              <Icon
                aria-hidden
                className={cn("size-4 shrink-0", checked ? "text-primary" : "text-muted-foreground")}
              />
              <span className="min-w-0 flex-1 truncate font-medium text-sm leading-tight">{label}</span>
              <RowCheck checked={checked} />
            </button>
          );
        })}
      </div>
      {!existing ? null : folder ? (
        <div
          data-testid="new-project-folder-chosen"
          className="flex min-w-0 items-center gap-3 rounded-lg border bg-card py-1.5 pr-1.5 pl-3"
        >
          <Folder aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate font-medium text-sm">{folder.name}</span>
          <Button
            id={CHOOSE_ID}
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:h-11"
            disabled={disabled || picking}
            onClick={() => (native ? void pick() : onFolderChange(null))}
          >
            {picking ? <Spinner /> : null}
            Change
          </Button>
        </div>
      ) : native ? (
        <Button
          id={CHOOSE_ID}
          type="button"
          variant="outline"
          className="w-fit max-md:h-11"
          disabled={disabled || picking}
          onClick={() => void pick()}
          data-testid="new-project-folder-pick"
        >
          {picking ? <Spinner /> : <FolderOpen />}
          Choose a folder…
        </Button>
      ) : (
        <FolderBrowser
          id={CHOOSE_ID}
          deviceId={deviceId}
          device={device}
          disabled={disabled}
          onChoose={onFolderChange}
        />
      )}
      {existing && error ? (
        <p role="alert" data-testid="new-project-folder-error" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
