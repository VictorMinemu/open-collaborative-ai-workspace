"use client";

import type { AppCard, AppVersionInfo } from "@ocw/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import { useAppVersions, useRenameApp, useRestoreVersion } from "@/lib/app-queries";
import { relativeTime } from "@/lib/utils";

export function RenameAppDialog({ app, close }: { app: AppCard; close: () => void }) {
  const rename = useRenameApp(app.id);
  const [name, setName] = useState(app.name);
  const [icon, setIcon] = useState(app.icon);
  const [description, setDescription] = useState(app.description);
  const save = () =>
    rename.mutate(
      { name: name.trim(), description: description.trim(), ...(icon.trim() ? { icon: icon.trim() } : {}) },
      { onSuccess: close },
    );
  return (
    <Dialog open onOpenChange={(open) => !open && !rename.isPending && close()}>
      <DialogContent>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !rename.isPending) save();
          }}
        >
          <DialogHeader>
            <DialogTitle>Name and icon</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid grid-cols-[4.5rem_1fr] gap-3">
              <FormField id="app-icon" label="Icon">
                <Input
                  id="app-icon"
                  className="h-11 text-center text-xl"
                  value={icon}
                  onChange={(e) => setIcon(e.currentTarget.value)}
                />
              </FormField>
              <FormField id="app-name" label="Name">
                <Input
                  id="app-name"
                  className="h-11"
                  maxLength={60}
                  value={name}
                  onChange={(e) => setName(e.currentTarget.value)}
                />
              </FormField>
            </div>
            <FormField id="app-description" label="What it is for">
              <Textarea
                id="app-description"
                rows={3}
                maxLength={300}
                value={description}
                onChange={(e) => setDescription(e.currentTarget.value)}
              />
            </FormField>
            {rename.isError ? (
              <p role="alert" className="text-destructive text-sm">
                {errorMessage(rename.error)}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" className="min-h-11" disabled={!name.trim() || rename.isPending}>
              {rename.isPending ? <Spinner /> : null}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const madeBy = (version: AppVersionInfo) => {
  const who = version.author?.name ?? "Someone";
  if (version.madeBy === "agent") return `${who}'s agent`;
  return version.madeBy === "work_zone" ? `${who} from Work Zone` : who;
};

/** Every version the app has had. Going back adds a new version, so nothing is lost. */
export function AppVersionsSheet({
  app,
  close,
  onRestored,
}: {
  app: AppCard;
  close: () => void;
  onRestored: () => void;
}) {
  const versions = useAppVersions(app.id, true);
  const restore = useRestoreVersion(app.id);
  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent side="right" className="w-full max-w-md">
        <div className="border-b px-5 py-4 pr-14">
          <SheetTitle>Versions</SheetTitle>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5">
          {versions.isPending ? (
            <div className="grid gap-3 py-5" role="status" aria-label="Loading versions">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : versions.isError ? (
            <p role="alert" className="py-5 text-sm">
              {errorMessage(versions.error)}
            </p>
          ) : (
            <ol className="divide-y">
              {versions.data.versions.map((version) => (
                <li key={version.id} className="flex min-h-16 items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-sm [overflow-wrap:anywhere]">
                      {version.note || (version.number === 1 ? "First version" : `Version ${version.number}`)}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {version.number} · {madeBy(version)} · {relativeTime(version.createdAt)}
                    </p>
                  </div>
                  {version.current ? (
                    <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-xs">Now</span>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className="max-md:h-11"
                      disabled={restore.isPending}
                      onClick={() =>
                        restore.mutate(version.id, {
                          onSuccess: () => {
                            toast.success(`Back to version ${version.number}`);
                            close();
                            onRestored();
                          },
                          onError: (error) => toast.error(errorMessage(error)),
                        })
                      }
                    >
                      Go back to this
                    </Button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
