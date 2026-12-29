"use client";
import { FolderAlias, FolderGitRef, type FolderRefusal, type FolderView } from "@ocw/contracts";
import {
  FolderDestinations,
  type FolderExportPreview,
  type FolderExportSelection,
} from "@ocw/contracts/folder-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderPlus, GitBranch, Package, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { api } from "@/lib/api";
import { type OcwDesktopApi, useDesktop } from "@/lib/desktop";
import { fetchFolderAccess, refreshFolders, submitFolderIntent } from "./api";
import { FolderSnapshotPreview } from "./folder-snapshot-preview";
import {
  acceptSnapshotPreview,
  confirmSnapshot,
  type Destination,
  exportProblem,
  getSnapshots,
  matchingStart,
  mergeStatuses,
  newSnapshot,
  type SnapshotDraft,
  type StartAck,
  snapshotKey,
  snapshotSelection,
  sourceHeld,
} from "./snapshot-api";

export function SnapshotGuidance() {
  return (
    <p className="text-sm">
      Open Tandem on the computer that holds the folder to choose it and approve a transfer. You can follow
      the session here once it starts.
    </p>
  );
}
type Option = { label: string; value: string; disabled?: boolean };
function Picker({
  label,
  value,
  items,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  items: Option[];
  onChange: (key: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Select
        items={items}
        disabled={disabled || !items.length}
        value={value || null}
        onValueChange={(v) => onChange(v ?? "")}
      >
        <SelectTrigger className="min-h-11 w-full" id={id} placeholder={`Choose ${label.toLowerCase()}`} />
        <SelectContent>
          {items.map((x) => (
            <SelectItem className="min-h-11" value={x.value} key={x.value} disabled={x.disabled === true}>
              {x.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function SnapshotChoices({
  draft: d,
  folders,
  destinations,
  busy,
  loading = false,
  onChange,
  onChoose,
}: {
  draft: SnapshotDraft;
  folders: readonly FolderView[];
  destinations: readonly Destination[];
  busy: boolean;
  loading?: boolean;
  onChange: (next: SnapshotDraft) => void;
  onChoose: (alias: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [alias, setAlias] = useState("Project files");
  const id = useId();
  const services = [...new Map(destinations.map((x) => [x.serviceDeviceId, x])).values()];
  const runtimes = destinations.filter((x) => x.serviceDeviceId === d.serviceDeviceId);
  const target = runtimes.find((x) => x.runtime === d.runtime);
  const validRef = FolderGitRef.safeParse(d.ref).success;
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <div className="grid gap-2">
        {folders.length ? (
          <Picker
            label="Local folder"
            disabled={busy}
            value={d.folderId}
            items={folders.map((f) => ({
              label: f.online ? f.alias : `${f.alias} · ${f.pendingSync ? "Waiting to sync" : "Unavailable"}`,
              value: f.folderId,
              disabled: !f.online,
            }))}
            onChange={(folderId) => onChange({ ...newSnapshot, folderId })}
          />
        ) : null}
        {adding || !folders.length ? (
          <div className="grid gap-2 rounded-lg border p-3">
            <label className="font-medium" htmlFor={id + "-alias"}>
              Folder alias
            </label>
            <Input
              className="min-h-11"
              id={id + "-alias"}
              disabled={busy}
              value={alias}
              maxLength={64}
              onChange={(e) => setAlias(e.target.value)}
            />
            <p className="text-[13px] text-muted-foreground">
              Keep private. You can give a bot access separately in Devices.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                className="min-h-11"
                variant="outline"
                disabled={busy || !FolderAlias.safeParse(alias).success}
                onClick={() => {
                  onChoose(alias);
                  setAdding(false);
                }}
              >
                Choose a folder
              </Button>
              {folders.length ? (
                <Button type="button" className="min-h-11" variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <Button
            type="button"
            className="min-h-11 justify-self-start"
            variant="outline"
            onClick={() => setAdding(true)}
            disabled={busy}
          >
            <FolderPlus aria-hidden className="size-4" />
            Choose a folder
          </Button>
        )}
      </div>
      <div className="grid gap-3">
        {services.length ? (
          <Picker
            label="Server"
            value={d.serviceDeviceId}
            items={services.map((x) => ({
              value: x.serviceDeviceId,
              label: `${x.serviceName} · ${x.serviceOwnerName}`,
            }))}
            disabled={busy}
            onChange={(serviceDeviceId) => onChange({ ...d, serviceDeviceId, runtime: "", model: "" })}
          />
        ) : null}
        {d.folderId && !services.length ? (
          <p className="text-muted-foreground">
            {loading
              ? "Checking available servers…"
              : "No compatible server is available. Ask your administrator for an isolated server with a supported runtime and a workspace account."}
          </p>
        ) : null}
        {runtimes.length ? (
          <div className="grid min-w-0 gap-3 md:grid-cols-2">
            <Picker
              label="Runtime"
              disabled={busy}
              value={d.runtime}
              items={runtimes.map((x) => ({
                value: x.runtime,
                label: x.runtime === "codex" ? "Codex" : "Claude Code",
              }))}
              onChange={(v) =>
                onChange({ ...d, runtime: runtimes.find((x) => x.runtime === v)?.runtime ?? "", model: "" })
              }
            />
            <Picker
              label="Model"
              disabled={busy}
              value={d.model}
              items={(target?.models ?? []).map((value) => ({ value, label: value }))}
              onChange={(model) => onChange({ ...d, model })}
            />
          </div>
        ) : null}
        {target ? (
          <p className="text-[13px] text-muted-foreground">
            Workspace account · Usage is charged to the workspace under its limits.
          </p>
        ) : null}
      </div>
      <fieldset className="grid gap-2" disabled={busy}>
        <legend className="mb-2 font-medium">What to send</legend>
        {(["git", "archive"] as const).map((transport) => {
          const Icon = transport === "git" ? GitBranch : Package;
          return (
            <label
              key={transport}
              className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 has-checked:border-ring"
            >
              <input
                type="radio"
                name={id + "-transport"}
                checked={transport === d.transport}
                onChange={() => onChange({ ...d, transport })}
              />
              <Icon aria-hidden className="size-4" />
              {transport === "git" ? "Git revision" : "Folder archive"}
            </label>
          );
        })}
        {d.transport === "git" ? (
          <>
            <label htmlFor={id + "-ref"}>Local Git reference or commit</label>
            <Input
              id={id + "-ref"}
              className="min-h-11 font-mono"
              aria-invalid={!validRef}
              value={d.ref}
              maxLength={200}
              onChange={(e) => onChange({ ...d, ref: e.target.value })}
            />
            <p className="text-[13px] text-muted-foreground">
              {validRef
                ? "Only a clean revision can be sent."
                : "Use HEAD, a full local branch or tag reference, or a full commit ID."}
            </p>
          </>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            A copy of eligible saved text files, up to 2,000 entries and 24 MiB.
          </p>
        )}
      </fieldset>
      <p>Save open files first. Tandem can compare saved changes only.</p>
    </div>
  );
}
type SnapshotProps = {
  ownerId: string;
  organizationId: string;
  onClose: () => void;
  onStart: (sessionId: string) => void;
};
type Attempt = { ack: StartAck | null; selection: FolderExportSelection };
/** The review replaces all the focusable inputs. Put keyboard users at the
 * beginning of the scrollable disclosure before the confirmation controls. */
export function SnapshotBody({ reviewing, children }: { reviewing: boolean; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reviewing || !body.current) return;
    body.current.scrollTop = 0;
    body.current.focus({ preventScroll: true });
  }, [reviewing]);
  return (
    <DialogBody
      ref={body}
      role={reviewing ? "region" : undefined}
      aria-label={reviewing ? "Snapshot details" : undefined}
      tabIndex={reviewing ? 0 : undefined}
      className="grid min-w-0 gap-3 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {children}
    </DialogBody>
  );
}

function SnapshotForm({
  ownerId,
  organizationId,
  desktop,
  onClose,
  onStart,
}: SnapshotProps & { desktop: OcwDesktopApi }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(newSnapshot);
  const [nextStart, setNextStart] = useState(() => crypto.randomUUID());
  const [preview, setPreview] = useState<FolderExportPreview | null>(null);
  const [problem, setProblem] = useState<FolderRefusal | null>(null);
  const [step, setStep] = useState<"choose" | "review" | "confirm" | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [delayed, setDelayed] = useState(false);
  const running = useRef(false),
    live = useRef(true),
    navigated = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const base = ["localFolders", organizationId, ownerId, "export"] as const;
  const roots = useQuery({
    queryKey: base,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      const device = await desktop.localFolderDevice?.();
      if (!device?.connected || device.ownerId !== ownerId || device.organizationId !== organizationId)
        throw Error("Unavailable");
      return fetchFolderAccess(device, desktop, signal);
    },
  });
  const current = useQuery({
    queryKey: snapshotKey(organizationId, ownerId),
    structuralSharing: mergeStatuses,
    queryFn: ({ signal }) => getSnapshots(signal),
    retry: false,
    gcTime: 0,
    refetchInterval: attempt && !delayed ? 2000 : false,
  });
  const folder = roots.data?.folders.find((f) => f.folderId === draft.folderId);
  const active = current.data?.find((x) => x.folderId === folder?.folderId && sourceHeld(x));
  const targets = useQuery({
    queryKey: [...base, folder?.folderId, folder?.revision],
    retry: false,
    gcTime: 0,
    enabled: !!folder?.online && !active && !attempt,
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) =>
      (
        await api.get(`/api/v1/local-folders/${folder?.folderId}/destinations`, {
          schema: FolderDestinations,
          signal,
        })
      ).destinations,
  });
  const destinations = targets.data ?? [];
  const ready =
    !!snapshotSelection(draft, nextStart, folder, destinations) &&
    !active &&
    !targets.isError &&
    !current.isError &&
    !current.isPending &&
    !!roots.data?.device?.connected &&
    !roots.isError;
  const progress = current.data?.find(
    (x) => x.startId === attempt?.selection.startId && x.folderId === attempt?.selection.folderId,
  );
  useEffect(() => {
    if (!attempt) return;
    const timer = setTimeout(() => setDelayed(true), 90000);
    return () => clearTimeout(timer);
  }, [attempt]);
  useEffect(() => {
    if (!attempt || !progress || navigated.current) return;
    const { selection, ack } = attempt;
    const received = ack ?? {
      kind: "started",
      startId: selection.startId,
      preparationId: progress.preparationId,
      generation: progress.generation,
    };
    const id = matchingStart(received, selection, progress);
    if (id) {
      navigated.current = true;
      onStart(id);
    }
  }, [attempt, progress, onStart]);
  useEffect(() => {
    if (!preview || step === "confirm") return;
    const target = destinations.find(
      (x) =>
        x.serviceDeviceId === preview.selection.serviceDeviceId && x.runtime === preview.selection.runtime,
    );
    const selection = snapshotSelection(draft, preview.selection.startId, folder, destinations);
    if (
      !ready ||
      !selection ||
      !acceptSnapshotPreview(selection, preview) ||
      folder?.alias !== preview.alias ||
      target?.serviceOwnerId !== preview.serviceOwnerId ||
      target.administrators !== preview.administrators ||
      target.serviceOwnerName !== preview.serviceOwnerName ||
      target.serviceName !== preview.serviceName
    ) {
      setPreview(null);
      setProblem("changed");
      return;
    }
    const timer = setTimeout(
      () => {
        setPreview(null);
        setProblem("expired");
      },
      Math.max(0, preview.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [preview, ready, step, draft, folder, destinations]);
  function change(next: SnapshotDraft) {
    if (running.current) return;
    setPreview(null);
    setDraft(next);
    setProblem(null);
  }
  async function run(next: NonNullable<typeof step>, fn: () => Promise<void>) {
    if (running.current || !live.current) return;
    running.current = true;
    setStep(next);
    setProblem(null);
    try {
      await fn();
    } catch {
      if (live.current) setProblem("unavailable");
    } finally {
      running.current = false;
      if (live.current) setStep(null);
    }
  }
  function choose(alias: string) {
    const scope = roots.data?.identity;
    if (!scope) return;
    void run("choose", async () => {
      const saved = await submitFolderIntent(scope, { kind: "choose", alias }, desktop);
      if (!live.current) return;
      if (saved.kind === "refused") return setProblem(saved.code);
      await refreshFolders(qc, scope);
      await roots.refetch();
      if (live.current) setDraft({ ...newSnapshot, folderId: saved.folderId });
    });
  }
  function review() {
    if (!ready) return;
    const selection = snapshotSelection(draft, nextStart, folder, destinations);
    if (!selection) return;
    void run("review", async () => {
      setNextStart(crypto.randomUUID());
      const received = await desktop.previewFolderExport?.(selection);
      if (!live.current) return;
      if (received?.kind === "refused") return setProblem(received.code);
      const safe = acceptSnapshotPreview(selection, received);
      if (!safe) return setProblem("stale");
      setPreview(safe);
    });
  }
  function send() {
    if (!preview || !ready) return;
    const selection = preview.selection;
    void run("confirm", async () => {
      const reply = await confirmSnapshot(desktop, preview).catch(() => null);
      if (!live.current) return;
      setPreview(null);
      if (reply?.kind === "refused" && reply.code !== "unavailable") {
        setProblem(reply.code);
        if (reply.code === "busy") await current.refetch();
        return;
      }
      // If delivery is ambiguous, look up this exact native start. Never
      // schedule a second export because the desktop reply was interrupted.
      setAttempt({ selection, ack: reply?.kind === "started" ? reply : null });
      await current.refetch();
    });
  }
  const reconnect = () => {
    void roots.refetch();
    void current.refetch();
    if (folder?.online) void targets.refetch();
  };
  const stopped = progress && ["closing", "stopped", "released"].includes(progress.phase);
  const busy = step !== null;
  return (
    <>
      <SnapshotBody reviewing={!!preview && !attempt}>
        {attempt ? (
          <div className="grid gap-3" role="status">
            {stopped ? (
              <p>
                The server could not start this session. Check the folder in Devices for any work still
                waiting to return.
              </p>
            ) : (
              <p>
                {!progress?.frozenAt
                  ? "Preparing the saved copy…"
                  : progress.dispatchedAt
                    ? "Checking the server copy…"
                    : "Sending the folder…"}
              </p>
            )}
            {delayed || current.isError ? (
              <p>
                Still waiting for confirmation. You can close this window and check the folder in Devices.
              </p>
            ) : null}
          </div>
        ) : preview ? (
          <FolderSnapshotPreview preview={preview} />
        ) : roots.isError || current.isError ? (
          <p role="alert">Reconnect this computer to your workspace, then check your folders again.</p>
        ) : roots.isPending || current.isPending ? (
          <p role="status">Checking this computer…</p>
        ) : (
          <>
            <SnapshotChoices
              draft={draft}
              onChange={change}
              onChoose={choose}
              folders={roots.data?.folders ?? []}
              destinations={destinations}
              loading={targets.isFetching}
              busy={busy}
            />
            {active ? (
              <p role="status">
                In use on server. Check the existing session or its return status in Devices.
              </p>
            ) : null}
            {targets.isError ? <p role="alert">The server list could not be loaded.</p> : null}
          </>
        )}
        {problem ? <p role="alert">{exportProblem(problem)}</p> : null}
        {step ? (
          <p role="status">
            {step === "choose"
              ? "Choose the folder on this computer."
              : step === "review"
                ? "Checking saved files and access…"
                : "Confirm the transfer on this computer."}
          </p>
        ) : null}
      </SnapshotBody>
      <DialogFooter className="flex-wrap gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <Button variant="outline" className="min-h-11" type="button" onClick={onClose} disabled={busy}>
          {attempt ? "Close" : "Cancel"}
        </Button>
        {attempt ? (
          <Button
            type="button"
            className="min-h-11"
            disabled={current.isFetching}
            onClick={() => current.refetch()}
          >
            <RefreshCw aria-hidden className="size-4" />
            Check status
          </Button>
        ) : preview ? (
          <>
            <Button
              variant="ghost"
              className="min-h-11"
              type="button"
              disabled={busy}
              onClick={() => setPreview(null)}
            >
              Back
            </Button>
            <Button type="button" className="min-h-11" disabled={!ready || busy} onClick={send}>
              Send and start
            </Button>
          </>
        ) : active?.sessionId ? (
          <Button
            type="button"
            className="min-h-11"
            onClick={() => active.sessionId && onStart(active.sessionId)}
          >
            Open session
          </Button>
        ) : roots.isError || current.isError || targets.isError || active ? (
          <Button type="button" className="min-h-11" onClick={reconnect} disabled={busy}>
            Check again
          </Button>
        ) : (
          <Button type="button" className="min-h-11" disabled={!ready || busy} onClick={review}>
            {problem ? "Refresh preview" : "Review transfer"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

export function FolderSnapshotDialog(props: SnapshotProps) {
  const desktop = useDesktop();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] sm:max-w-[35rem]"
        data-testid="folder-snapshot-dialog"
      >
        <DialogHeader>
          <DialogTitle className="font-semibold text-lg">Local folder on a server</DialogTitle>
          <DialogDescription>
            Start a private Work Zone session with a saved copy. Send prompts after the session opens.
          </DialogDescription>
        </DialogHeader>
        {desktop?.localFolderDevice && desktop.previewFolderExport && desktop.confirmFolderExport ? (
          <SnapshotForm {...props} desktop={desktop} />
        ) : (
          <>
            <DialogBody>
              <SnapshotGuidance />
            </DialogBody>
            <DialogFooter>
              <Button type="button" className="min-h-11" onClick={props.onClose}>
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
