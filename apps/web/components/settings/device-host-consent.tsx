"use client";

import {
  type Device,
  type IssueWorkHostGrant,
  PERMISSION_MODE_LABELS,
  type PermissionMode,
  type Project,
  type RuntimeId,
  type WorkAdmissionReview,
  type WorkHostGrantList,
  type WorkProjectTeam,
} from "@ocw/contracts";
import { useEffect, useRef, useState } from "react";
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
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { RUNTIMES } from "@/components/work-zone/meta";
import { isApiError } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { useUnits } from "@/lib/org-queries";
import { signedInMe, useMe, useMembers } from "@/lib/queries";
import { canHost, type HostAction, useWorkHost } from "@/lib/work-host-queries";
import { useWorkProject } from "@/lib/work-project-queries";
import { useProjects } from "@/lib/workzone-queries";
import { ModeSelect } from "./device-sharing";

interface ReviewProps {
  deviceId: string;
  reviews: readonly WorkAdmissionReview[];
  projectName(id: string): string;
  requesterName(id: string): string;
  busy: boolean;
  decide(request: WorkAdmissionReview, decision: "accept" | "reject"): void;
}

/** A decision is a one-time response. No request details are fetched beyond the owner projection. */
export function ReviewList({ deviceId, reviews, projectName, requesterName, busy, decide }: ReviewProps) {
  const [now, tick] = useState(() => Date.now());
  const pending = reviews.filter((row) => row.deviceId === deviceId && Date.parse(row.expiresAt) > now);
  const deadline = Math.min(...pending.map((row) => Date.parse(row.expiresAt)));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => tick(Date.now()), Math.max(0, deadline - Date.now() + 5));
    return () => clearTimeout(timer);
  }, [deadline]);
  if (!pending.length) return <p className="text-muted-foreground text-xs">No pending requests.</p>;
  return (
    <ul className="grid gap-2" aria-label="Pending session requests">
      {pending.map((row) => (
        <li
          key={row.requestId}
          data-testid="host-request"
          className="grid min-w-0 gap-2 rounded-lg border bg-muted/20 p-3"
        >
          <div className="min-w-0 space-y-1">
            <p className="break-words font-medium text-sm [overflow-wrap:anywhere]">
              {requesterName(row.requesterId)} · {projectName(row.projectId)}
            </p>
            <p className="text-sm">
              {RUNTIMES[row.runtime].label} · {PERMISSION_MODE_LABELS[row.permissionMode]}
            </p>
            <p className="text-muted-foreground text-xs">
              Request expires <time dateTime={row.expiresAt}>{dateTimeText(new Date(row.expiresAt))}</time>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button className="max-md:h-11" size="sm" disabled={busy} onClick={() => decide(row, "accept")}>
              Approve once
            </Button>
            <Button
              className="max-md:h-11"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => decide(row, "reject")}
            >
              Decline
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function DeviceHostConsent({ device }: { device: Device }) {
  const me = signedInMe(useMe({ enabled: false }));
  const { grants, requests, change, refresh, viewer } = useWorkHost(device);
  if (!viewer || !canHost(device, me?.user.id)) return null;
  // The device list does not attest to a key. The server returns a generation only for a verified owner.
  if (grants.isError) {
    if (isApiError(grants.error, 404) || isApiError(grants.error, 403)) return null;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 border-t p-4 text-sm">
        <p role="alert">Could not check session permissions.</p>
        <Button variant="outline" size="sm" onClick={() => void refresh()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!grants.data) return null;
  return (
    <HostPanel
      key={`${viewer}:${grants.data.keyGeneration}`}
      device={device}
      binding={grants.data}
      reviews={requests.isError ? undefined : requests.data?.requests}
      failed={requests.isError}
      refresh={() => void refresh()}
      change={change.mutateAsync}
    />
  );
}

function HostPanel({
  device,
  binding,
  reviews,
  failed,
  refresh,
  change,
}: {
  device: Device;
  binding: WorkHostGrantList;
  reviews: WorkAdmissionReview[] | undefined;
  failed: boolean;
  refresh(): void;
  change(action: HostAction): Promise<void>;
}) {
  const members = useMembers();
  const projects = useProjects();
  const units = useUnits();
  const [show, setShow] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const folders = (projects.data ?? []).filter((p) => p.deviceId === device.id && p.kind !== "scratch");
  const projectName = (id: string) => folders.find((p) => p.id === id)?.name ?? "Unavailable project";
  const memberName = (id: string) =>
    members.data?.members.find((m) => m.userId === id)?.displayName ?? "Workspace member";
  async function apply(action: HostAction) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    setProblem("");
    try {
      await change(action);
      setShow(false);
      setMessage(
        action.kind === "decide"
          ? action.decision === "accept"
            ? "Session approved once."
            : "Request declined."
          : action.kind === "issue"
            ? "Project permission added."
            : "Project permission revoked.",
      );
    } catch {
      setProblem("This permission or request could not be changed. Review the latest details and try again.");
    } finally {
      lock.current = false;
      setBusy(false);
      if (action.kind !== "issue") heading.current?.focus();
    }
  }
  return (
    <section
      className="grid min-w-0 gap-3 border-t px-4 py-3"
      data-testid="host-consent"
      aria-label="Session approval"
    >
      <div>
        <h3 className="font-medium text-sm outline-none" tabIndex={-1} ref={heading}>
          Session requests
        </h3>
        <p className="text-muted-foreground text-xs">
          {device.hostKind === "service" && device.shared
            ? "Team projects on this shared server start without asking you. Revoke a project’s permission to approve its starts yourself."
            : "Approve a single start on this device. Sharing and mode limits still apply."}
        </p>
      </div>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm">
            Could not check requests.
          </p>
          <Button variant="outline" size="sm" onClick={refresh}>
            Try again
          </Button>
        </div>
      ) : (
        reviews && (
          <ReviewList
            deviceId={device.id}
            reviews={reviews}
            projectName={projectName}
            requesterName={memberName}
            busy={busy}
            decide={(request, decision) => void apply({ kind: "decide", request, decision })}
          />
        )
      )}
      <p role="status" className="text-xs empty:hidden">
        {message}
      </p>
      {!show && problem && (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium text-sm">Project permissions</h4>
        <Button
          size="sm"
          className="max-md:h-11"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setProblem("");
            setShow(true);
          }}
        >
          Add permission
        </Button>
      </div>
      {binding.grants.length > 0 ? (
        <ul className="grid gap-2" aria-label="Project permissions">
          {binding.grants.map((grant) => {
            const { scope } = grant;
            const who =
              scope.kind === "project"
                ? "Everyone with access"
                : (units.data?.units.find((u) => u.id === scope.teamId)?.name ?? "Assigned team");
            return (
              <li
                key={grant.id}
                data-testid="host-grant"
                className="flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <p>
                    {projectName(scope.projectId)} · {who}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {RUNTIMES[grant.runtime].label} · Up to {PERMISSION_MODE_LABELS[grant.maxMode]}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="max-md:h-11"
                  disabled={busy}
                  onClick={() => void apply({ kind: "revoke", grant })}
                >
                  Revoke permission
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          Allow future starts for a project or an assigned team until you revoke permission.
        </p>
      )}
      <Dialog open={show} onOpenChange={(next) => !busy && setShow(next)}>
        <DialogContent className="motion-reduce:transition-none" data-testid="add-host-permission">
          <DialogHeader>
            <DialogTitle>Add project permission</DialogTitle>
            <DialogDescription>
              People who already have access can start future sessions without asking each time. Your other
              limits still apply.
            </DialogDescription>
          </DialogHeader>
          {show && (
            <GrantForm
              folders={folders.filter((p) => p.available && !p.teamProjectHidden)}
              device={device}
              generation={binding.keyGeneration}
              busy={busy}
              problem={problem}
              save={(input) => void apply({ kind: "issue", input })}
              cancel={() => setShow(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

type Choice = { value: string; label: string };
function Picker({
  label,
  options,
  value,
  choose,
}: {
  label: string;
  options: Choice[];
  value: string | null;
  choose(value: string): void;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      <span className="font-medium text-sm">{label}</span>
      <Select items={options} value={value} onValueChange={(next) => next && choose(next)}>
        <SelectTrigger className="min-w-0 max-md:h-11" aria-label={label} placeholder="Choose…" />
        <SelectContent className="max-w-[calc(100vw-2rem)] motion-reduce:transition-none">
          {options.map(({ value, label }) => (
            <SelectItem key={value} value={value} className="max-md:min-h-11 [overflow-wrap:anywhere]">
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function GrantForm({
  folders,
  device,
  generation,
  busy,
  problem,
  save,
  cancel,
}: {
  folders: Project[];
  device: Device;
  generation: number;
  busy: boolean;
  problem: string;
  save(input: IssueWorkHostGrant): void;
  cancel(): void;
}) {
  const [folder, setFolder] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeId | null>(null);
  const [mode, setMode] = useState<PermissionMode>("default");
  const selected = folders.find((p) => p.id === folder);
  const available = device.runtimes.filter((r) => r.installed);
  const active = available.find((r) => r.id === runtime);
  return (
    <>
      <DialogBody className="grid gap-4">
        {folders.length ? (
          <Picker
            label="Project folder"
            options={folders.map((p) => ({ value: p.id, label: p.name }))}
            value={selected?.id ?? null}
            choose={setFolder}
          />
        ) : (
          <p className="text-sm">Register a folder on this device first.</p>
        )}
        {available.length ? (
          <Picker
            label="Runtime"
            options={available.map((r) => ({ value: r.id, label: RUNTIMES[r.id].label }))}
            value={active?.id ?? null}
            choose={(id) => setRuntime(available.find((r) => r.id === id)?.id ?? null)}
          />
        ) : (
          <p className="text-sm">Install a supported runtime on this device first.</p>
        )}
        <div className="grid gap-1">
          <span className="font-medium text-sm">Maximum mode</span>
          <ModeSelect
            value={mode}
            onChange={setMode}
            label="Maximum mode"
            testId="host-mode"
            fullAccessAllowed={device.fullAccessOptIn}
          />
        </div>
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
      </DialogBody>
      <GrantScope
        key={selected?.id}
        project={selected}
        device={device}
        generation={generation}
        runtime={active?.id}
        mode={mode}
        busy={busy}
        cancel={cancel}
        save={save}
      />
    </>
  );
}

type ScopeProps = {
  project: Project | undefined;
  device: Device;
  generation: number;
  runtime: RuntimeId | undefined;
  mode: PermissionMode;
  busy: boolean;
  cancel(): void;
  save(input: IssueWorkHostGrant): void;
};

function GrantScope(props: ScopeProps) {
  return props.project?.teamProject ? (
    <AssignedScope {...props} unitId={props.project.teamProject.id} />
  ) : (
    <ScopeChoice {...props} teams={[]} />
  );
}

function AssignedScope(props: ScopeProps & { unitId: string }) {
  const detail = useWorkProject(props.unitId);
  const linked = detail.data?.repos.some(
    (r) => r.projectId === props.project?.id && r.deviceId === props.device.id,
  );
  if (detail.isError || detail.data?.archived || (detail.data && !linked))
    return <p role="alert">Choose a currently assigned project.</p>;
  if (!detail.data) return <p role="status">Checking teams…</p>;
  return <ScopeChoice {...props} teams={detail.data.teams.filter((t) => t.kind === "team")} />;
}

function ScopeChoice({
  teams,
  device,
  generation,
  project,
  runtime,
  mode,
  busy,
  cancel,
  save,
}: ScopeProps & { teams: WorkProjectTeam[] }) {
  const [who, choose] = useState<string | null>(null);
  const team = teams.find((t) => t.id === who);
  const allowed = who === "project" || !!team;
  const ready = allowed && project && runtime && (mode !== "fullAccess" || device.fullAccessOptIn);
  return (
    <>
      {project && (
        <Picker
          label="Who can start"
          options={[
            { value: "project", label: "Everyone with access" },
            ...teams.map((t) => ({ value: t.id, label: t.name })),
          ]}
          value={allowed ? who : null}
          choose={choose}
        />
      )}
      <DialogFooter>
        <Button variant="outline" className="max-md:h-11" onClick={cancel} disabled={busy}>
          Cancel
        </Button>
        <Button
          className="max-md:h-11"
          disabled={!ready || busy}
          onClick={() => {
            if (!ready || !project || !runtime) return;
            save({
              expectedRevision: 0,
              keyGeneration: generation,
              runtime,
              maxMode: mode,
              scope: team
                ? { kind: "team", teamId: team.id, projectId: project.id }
                : { kind: "project", projectId: project.id },
            });
          }}
        >
          Allow future starts
        </Button>
      </DialogFooter>
    </>
  );
}
