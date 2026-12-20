"use client";

import { WORK_PROJECT_LIMITS, type WorkSession } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { GitBranch } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { isApiError } from "@/lib/api";
import {
  refreshAfterCreation,
  useCreationTargets,
  useWorkProjectCreation,
} from "@/lib/work-project-creation-queries";
import { useWorkProjectParents } from "@/lib/work-project-queries";
import { useConvertScratch, wzKeys } from "@/lib/workzone-queries";
import { creationErrorCode, creationErrorText, nameFieldError, ownTeam } from "./projects/new-project/model";
import { ParentSelect } from "./projects/new-project-dialog";
import { ScratchConversion } from "./scratch";

const BUSY = "Wait for the current turn to finish, then convert.";

/** One modal for the header, expiry notice and both sizes of the Changes panel. */
export function ScratchControls({
  session,
  closeSheet,
  children,
}: {
  session: WorkSession;
  closeSheet: () => void;
  children: ReactNode;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const temporary = !!session.scratch && session.status !== "archived";
  const [requested, setRequested] = useState(false);
  const fromNotice = params.get("convert") === "1";
  const [name, setName] = useState(session.title.slice(0, WORK_PROJECT_LIMITS.nameMax));
  const [teamId, setTeamId] = useState<string | null>(null);
  const [git, setGit] = useState(true);
  const [id, setId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = useConvertScratch(session.id);
  const result = useWorkProjectCreation(id);
  const parents = useWorkProjectParents(temporary);
  const targets = useCreationTargets(temporary);
  const choices = parents.data ?? [];
  const team = choices.find((p) => p.id === teamId) ?? ownTeam(choices);
  const allowed =
    temporary && choices.length > 0 && !!targets.data?.devices.some((d) => d.deviceId === session.deviceId);
  const waiting = action.isPending || !!id;
  const busy = !["idle", "completed", "failed"].includes(session.status) || session.queuedCount > 0;
  const invalid = nameFieldError(name);
  const open = temporary && (requested || fromNotice);
  const context = { device: session.deviceName, team: team?.name ?? "", name: name.trim(), host: null };
  const close = () => {
    if (fromNotice) router.replace("/work-zone/" + session.id);
    setRequested(false);
  };
  useEffect(() => {
    if (!id || !result.data || result.data.state === "pending") return;
    if (result.data.state === "failed") {
      setError(
        creationErrorText(result.data.error, {
          device: session.deviceName,
          team: team?.name ?? "",
          name: name.trim(),
          host: null,
        }),
      );
    } else {
      refreshAfterCreation(qc);
      void qc.invalidateQueries({ queryKey: wzKeys.session(session.id) });
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
      void qc.invalidateQueries({ queryKey: wzKeys.devices });
      toast.success(`«${name.trim()}» is now a project of ${team?.name ?? "your team"}.`);
      if (fromNotice) router.replace("/work-zone/" + session.id);
      setRequested(false);
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-testid="session-title"]')?.focus(),
      );
    }
    setId(null);
  }, [id, result.data, session.deviceName, session.id, team?.name, name, qc, fromNotice, router]);
  function start() {
    if (!team || !allowed || busy || waiting || invalid || !session.deviceOnline) return;
    setError(null);
    action.mutate(
      { name: name.trim(), teamUnitId: team.id, git },
      {
        onSuccess: (r) => setId(r.id),
        onError: (e) =>
          setError(
            isApiError(e) && e.code === "session_busy"
              ? BUSY
              : creationErrorText(creationErrorCode(e), context),
          ),
      },
    );
  }
  const show = () => {
    closeSheet();
    setRequested(true);
    setName(session.title.slice(0, WORK_PROJECT_LIMITS.nameMax));
    setError(null);
  };
  return (
    <ScratchConversion.Provider value={allowed ? show : null}>
      {children}
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!v && !waiting) close();
        }}
      >
        <DialogContent
          data-testid="convert-dialog"
          className="max-md:inset-0 max-md:h-dvh max-md:max-h-dvh max-md:w-screen max-md:max-w-none max-md:translate-0 max-md:rounded-none md:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>Convert to project</DialogTitle>
            <DialogDescription>
              Keeps this folder and its files as a project of your team. The session goes on where it left
              off.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="grid content-start gap-5">
            <FormField id="scratch-project-name" label="Name" error={invalid ?? undefined}>
              <Input
                id="scratch-project-name"
                data-testid="convert-name"
                className="max-lg:h-11 max-lg:text-base"
                maxLength={WORK_PROJECT_LIMITS.nameMax}
                value={name}
                disabled={waiting}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
            </FormField>
            <FormField id="scratch-project-team" label="Team">
              <ParentSelect
                id="scratch-project-team"
                testId="convert-team"
                parents={choices}
                value={team?.id ?? null}
                disabled={waiting}
                loading={parents.isPending}
                onChange={(value) => {
                  setTeamId(value);
                  setError(null);
                }}
              />
            </FormField>
            <div className="flex items-start justify-between gap-3">
              <div>
                <label htmlFor="scratch-git" className="flex items-center gap-2 font-medium text-sm">
                  <GitBranch className="size-4" />
                  Track changes with Git
                </label>
                <p className="mt-1 text-muted-foreground text-xs">
                  Starts a Git history with the files as they are now.
                </p>
              </div>
              <Switch
                className="max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-3"
                data-testid="convert-git"
                id="scratch-git"
                checked={git}
                onCheckedChange={setGit}
                disabled={waiting}
              />
            </div>
            {allowed && team ? (
              <p className="text-[13px] text-muted-foreground">
                Moves to {team.name}’s folder on {session.deviceName}. {team.name} members can open it.
              </p>
            ) : null}
            {!waiting && busy ? (
              <p className="text-muted-foreground text-xs" id="scratch-busy">
                {BUSY}
              </p>
            ) : null}
            {!session.deviceOnline ? (
              <p role="alert">{session.deviceName} is offline. Try again when it’s back.</p>
            ) : null}
            {!allowed && !parents.isPending && !targets.isPending ? (
              <p role="alert">Only people who can create projects on this server can convert it.</p>
            ) : null}
            {error ? (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            ) : null}
            {result.isError ? (
              <Button variant="outline" onClick={() => result.refetch()}>
                Check again
              </Button>
            ) : null}
          </DialogBody>
          <DialogFooter className="pb-[max(1rem,env(safe-area-inset-bottom))]">
            <Button
              className="max-lg:h-11"
              variant="outline"
              disabled={waiting && !result.isError}
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              className="max-lg:h-11"
              disabled={!allowed || busy || !!invalid || waiting || !session.deviceOnline}
              aria-describedby={busy ? "scratch-busy" : undefined}
              data-testid="convert-confirm"
              onClick={start}
            >
              {waiting ? (
                <>
                  <Spinner />
                  Converting…
                </>
              ) : (
                "Convert"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ScratchConversion.Provider>
  );
}
