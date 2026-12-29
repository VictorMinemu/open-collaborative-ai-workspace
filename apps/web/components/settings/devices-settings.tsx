"use client";

import {
  type Device,
  ORG_ACCOUNT_POOL_TEXT,
  type RuntimeId,
  type RuntimeInfo,
  runtimeAccountState,
  runtimeAccountStateText,
  runtimeCanStart,
  runtimeInstallCommand,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  Check,
  FolderPlus,
  Laptop,
  Lock,
  Monitor,
  Plus,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { LocalFoldersPanel } from "@/components/local-folders/local-folders-panel";
import { useGrain } from "@/components/shell/module-gate";
import { Badge } from "@/components/ui/badge";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { OnlineDot, RUNTIMES, RuntimeLogo, STATUS } from "@/components/work-zone/meta";
import { errorMessage } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/config";
import { useDesktop, useThisDeviceId } from "@/lib/desktop";
import { useCan } from "@/lib/permissions";
import { signedInMe, useMe } from "@/lib/queries";
import { cn, relativeTime } from "@/lib/utils";
import { sessionHref } from "@/lib/work-zone-routes";
import { useWorkZonePolicy } from "@/lib/workzone-policy-queries";
import {
  prepareDeviceSession,
  useDevices,
  useRevokeDevice,
  useUpdateDevice,
  useWorkZoneOrgSync,
  wzKeys,
} from "@/lib/workzone-queries";
import { CopyLine } from "./copy-line";
import { DeviceBotConsents, showsBotConsents } from "./device-bot-consents";
import { DeviceHostConsent } from "./device-host-consent";
import { DeviceProjectsFact } from "./device-projects-fact";
import { DeviceSharing } from "./device-sharing";
import { PairApproveDialog, PairCodeField, PLATFORM_LABEL } from "./pair-approve-dialog";
import { compatFlag, DeviceRuntimeUpdates } from "./runtime-updates";

const PLATFORM = PLATFORM_LABEL;

/** The Devices page subtitle: it offers pairing only while `device.pair` is not decided off (07.3, P-08). */
export function DevicesSubtitle() {
  return useGrain("device.pair") === "off"
    ? "The computers you paired and who can use them"
    : "Pair computers that run your coding agents";
}

export function DevicesSettings() {
  const devices = useDevices();
  const me = signedInMe(useMe({ enabled: false }));
  const revoke = useRevokeDevice();
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [review, setReview] = useState<{ id: string; session: string } | null>(null);
  const [result, setResult] = useState("");
  const params = useSearchParams();
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [addTab, setAddTab] = useState<AddTab>("desktop");
  const opening = useRef(0);
  const [pairing, setPairing] = useState<{ id: number; code: string | null; viewer: string } | null>(null);
  const viewer = me ? JSON.stringify([me.organization.id, me.user.id, me.sessionId]) : null;
  const desktop = useDesktop();
  const thisDeviceId = useThisDeviceId();
  const qc = useQueryClient();
  const grain = useGrain("device.pair");
  const canPair = useCan("device.pair") && grain === "on";
  useWorkZoneOrgSync();

  // Consume the link once. An authorization URL never takes a decision or follows an account switch.
  const consumed = useRef(false);
  useEffect(() => {
    if (!viewer) return;
    const add = params.get("add");
    const pair = params.get("pair");
    if (pair !== null) {
      if (!consumed.current) {
        consumed.current = true;
        setAdding(false);
        setPairing({ code: pair.length <= 16 ? pair : "", viewer, id: ++opening.current });
        router.replace("/settings/devices", { scroll: false });
      }
      return;
    }
    consumed.current = false;
    if (add === "1" || add === "server") {
      setAddTab(add === "server" ? "server" : "desktop");
      setAdding(true);
    }
  }, [params, router, viewer]);

  useEffect(() => {
    setPairing((previous) => (previous?.viewer === viewer ? previous : null));
  }, [viewer]);
  const startReview = (code: string) => {
    if (!viewer || !canPair) return;
    setAdding(false);
    setPairing({ code, viewer, id: ++opening.current });
  };
  const openAdd = () => {
    setAddTab("desktop");
    setAdding(true);
  };
  const visible = me && !devices.isError ? (devices.data?.filter((d) => !d.revokedAt) ?? []) : [];
  const mine = visible.filter((d) => d.ownerUserId === me?.user.id);
  const others = visible.filter((d) => d.ownerUserId !== me?.user.id);
  const target =
    review && review.session === me?.sessionId
      ? visible.find((d) => d.id === review.id && d.viewerCan?.includes("device.revoke"))
      : undefined;
  const requestRevoke = (id: string, opener: HTMLButtonElement) => {
    if (!me || revoke.isPending) return;
    trigger.current = opener;
    revoke.reset();
    setResult("");
    setReview({ id, session: me.sessionId });
  };
  useEffect(() => {
    if (review && !target) {
      setReview(null);
      if (!revoke.isPending && !revoke.isSuccess) setResult("This device is no longer available.");
    }
  }, [review, target, revoke.isPending, revoke.isSuccess]);

  return (
    <div className="mx-auto grid w-full max-w-3xl gap-8 px-4 py-6 sm:px-6 sm:py-8">
      <section className="grid gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2
              ref={heading}
              tabIndex={-1}
              className="rounded-sm font-semibold text-[15px] tracking-tight focus-visible:outline-2 focus-visible:outline-ring"
            >
              Your devices
            </h2>
            {result ? (
              <p role="status" className="mt-1 text-sm">
                {result}
              </p>
            ) : null}
            <p className="mt-0.5 text-muted-foreground text-sm">
              Computers that run Claude Code or Codex for the Work Zone, on your own subscription.
            </p>
          </div>
          <div className="flex gap-2">
            {desktop && canPair ? (
              <Button
                variant="outline"
                onClick={async () => {
                  const res = await desktop.addProject();
                  if (res.ok) {
                    toast.success(
                      `Added ${res.project.name}`,
                      res.notice ? { description: res.notice } : undefined,
                    );
                    void qc.invalidateQueries({ queryKey: wzKeys.devices });
                  } else if (!res.canceled) toast.error(res.error);
                }}
              >
                <FolderPlus /> Add project from this computer
              </Button>
            ) : null}
            {canPair ? (
              <Button onClick={openAdd} data-testid="add-device">
                <Plus /> Add device
              </Button>
            ) : null}
          </div>
        </div>
        {devices.isError ? (
          <ServerUnreachable onRetry={() => devices.refetch()} retrying={devices.isFetching} />
        ) : devices.isLoading ? (
          <div className="grid gap-2">
            <Skeleton className="h-24" />
          </div>
        ) : mine.length === 0 && !canPair ? (
          <p
            data-testid="devices-none"
            className="rounded-xl border border-dashed px-6 py-8 text-center text-muted-foreground text-sm"
          >
            You have no paired devices.
          </p>
        ) : mine.length === 0 ? (
          <button
            type="button"
            onClick={openAdd}
            data-testid="add-first-device"
            className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center transition-colors hover:bg-accent/30"
          >
            <span className="flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Laptop className="size-5" />
            </span>
            <span className="font-medium text-sm">Connect your first device</span>
            <span className="max-w-sm text-muted-foreground text-sm">
              Install the desktop app (or the <code className="font-mono text-[12px]">ocw-runtime</code> CLI)
              and pair it with a one-time code.
            </span>
          </button>
        ) : (
          <ul className="grid gap-2" data-testid="device-list">
            {mine.map((d) => (
              <DeviceCard
                key={d.id}
                device={d}
                owned
                here={d.id === thisDeviceId}
                requestRevoke={requestRevoke}
              />
            ))}
          </ul>
        )}
      </section>

      {others.length > 0 ? (
        <section className="grid gap-3">
          <div>
            <h2 className="font-semibold text-[15px] tracking-tight">Team devices</h2>
            <p className="mt-0.5 text-muted-foreground text-sm">
              Shared devices are available when you start a session.
            </p>
          </div>
          <ul className="grid gap-2">
            {others.map((d) => (
              <DeviceCard key={d.id} device={d} owned={false} requestRevoke={requestRevoke} />
            ))}
          </ul>
        </section>
      ) : null}

      <Dialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open && !revoke.isPending) setReview(null);
        }}
      >
        <DialogContent
          showClose={!revoke.isPending}
          finalFocus={() => (trigger.current?.isConnected ? trigger.current : heading.current)}
        >
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">Revoke {target?.name}?</DialogTitle>
            <DialogDescription>
              It disconnects immediately and its running sessions stop. Pair it again with a new code to reuse
              it.
            </DialogDescription>
          </DialogHeader>
          {revoke.isError && target ? (
            <p role="alert" className="text-destructive text-sm">
              Couldn’t revoke this device. Check your connection and try again.
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={revoke.isPending}
              className="max-lg:min-h-11"
              onClick={() => setReview(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="max-lg:min-h-11"
              disabled={!target || revoke.isPending}
              data-testid="confirm-revoke"
              onClick={() => {
                if (!target || revoke.isPending) return;
                revoke.mutate(target.id, {
                  onSuccess: () => {
                    trigger.current = null;
                    setReview(null);
                    setResult("Device revoked.");
                  },
                });
              }}
            >
              {revoke.isPending ? (
                <>
                  <Spinner />
                  Revoking…
                </>
              ) : (
                <>
                  <Trash2 />
                  Revoke
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {pairing && viewer === pairing.viewer && grain !== "loading" ? (
        <PairApproveDialog
          key={pairing.id}
          code={pairing.code}
          open
          organization={me?.organization.name ?? ""}
          allowed={canPair}
          onOpenChange={(open) => {
            if (!open) setPairing(null);
          }}
          onRetry={startReview}
          onConsumed={() =>
            setPairing((current) => (current?.id === pairing.id ? { ...current, code: null } : current))
          }
        />
      ) : null}
      {adding && canPair && viewer ? (
        <AddDeviceDialog
          key={viewer}
          open
          onOpenChange={setAdding}
          initialTab={addTab}
          onPairCode={startReview}
        />
      ) : null}
    </div>
  );
}

export function DeviceSessions({ device: d, owned }: { device: Device; owned: boolean }) {
  const qc = useQueryClient();
  const sessions = d.activeSessions;
  const known = !d.revokedAt && sessions && sessions.length === d.activeSessionCount;
  return (
    <div className="grid min-w-0 gap-2 border-t px-4 py-3 text-sm" data-testid="device-sessions">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <span className="wrap-anywhere">
          {d.daemonVersion ? `Daemon ${d.daemonVersion}` : "Daemon version unknown"}
        </span>
        {d.lastSeenAt ? (
          <span>
            Last seen <time dateTime={d.lastSeenAt}>{relativeTime(d.lastSeenAt)}</time>
          </span>
        ) : (
          <span>Never connected</span>
        )}
        {!owned && d.viewerCan?.includes("device.revoke") ? <span>Administrator access</span> : null}
      </div>
      <p className="font-medium">
        {!known
          ? "Active sessions unavailable"
          : sessions.length === 0
            ? "No active sessions visible to you"
            : `${sessions.length} active ${sessions.length === 1 ? "session" : "sessions"} visible to you`}
      </p>
      {known && sessions.length ? (
        <ul aria-label={`Active sessions on ${d.name}`} className="grid gap-1">
          {sessions.map(({ id, status }, i) => (
            <li key={id} className="min-w-0">
              <Link
                href={sessionHref(id)}
                prefetch={false}
                onClick={() => prepareDeviceSession(qc, id)}
                className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border px-3 py-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className="font-medium">Session {i + 1}</span>
                <span className="text-muted-foreground text-xs">
                  {d.status === "offline" || status === "host_offline" ? "Parked" : STATUS[status].label}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function DeviceCard({
  device: d,
  owned,
  here = false,
  requestRevoke,
}: {
  device: Device;
  owned: boolean;
  /** The computer the desktop app runs on. */
  here?: boolean;
  requestRevoke: (id: string, opener: HTMLButtonElement) => void;
}) {
  // Decided by the API resolver: revoke = owner or admin; update (rename, share) = owner only.
  const canRevoke = d.viewerCan?.includes("device.revoke") ?? false;
  const canUpdate = owned && d.viewerCan?.includes("device.update");
  // 07.16 (D-22): an admin also decides which bots run on a headless server; the API decides again (`viewerCan.grant`).
  const canManageWorkZone = useCan("work_zone.manage");
  const online = d.status === "online";

  return (
    <li className="rounded-xl border bg-card" data-testid="device-card" data-status={d.status}>
      <div className="flex items-start gap-3 p-4">
        <span className="relative flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          {d.platform === "darwin" ? <Laptop className="size-5" /> : <Monitor className="size-5" />}
          <OnlineDot online={online} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-card" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate font-medium text-sm">{d.name}</p>
            {here ? <Badge variant="outline">This computer</Badge> : null}
            <Badge variant={online ? "success" : "outline"}>{online ? "Online" : "Offline"}</Badge>
            {d.shared ? (
              <Badge variant="brand">
                <Users /> Shared
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-muted-foreground text-xs">
            {PLATFORM[d.platform] ?? d.platform}
            {owned ? "" : ` · ${d.ownerName ?? "teammate"}`} · {d.projectCount} project
            {d.projectCount === 1 ? "" : "s"}
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {d.runtimes.length === 0 ? (
              <span className="text-muted-foreground text-xs">
                Runtimes are detected when the device connects.
              </span>
            ) : (
              d.runtimes.map((r) => <RuntimeChip key={r.id} device={d} runtime={r} />)
            )}
          </div>
        </div>
        {canRevoke ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Revoke ${d.name}`}
            className="text-muted-foreground hover:text-destructive max-lg:size-11"
            onClick={(event) => requestRevoke(d.id, event.currentTarget)}
            data-testid="revoke-device"
          >
            <Trash2 />
          </Button>
        ) : null}
      </div>
      <DeviceSessions device={d} owned={owned} />
      <DeviceFacts device={d} owned={owned} />
      {owned && d.hostKind === "desktop" ? <LocalFoldersPanel device={d} /> : null}
      {owned && d.viewerCan?.includes("device.use") ? <DeviceHostConsent device={d} /> : null}
      {canUpdate ? <DeviceSharing device={d} /> : null}
      {showsBotConsents(d, owned, canManageWorkZone) ? <DeviceBotConsents device={d} /> : null}
    </li>
  );
}

/**
 * A runtime on a device as a chip (07.18.1 D-12, D-13): where it would get its account, from the server's
 * `accountSources` through the shared rule. Pool-served reads "Org account pool" with the ready check; an app too old
 * for the pool says to update. Without `accountSources` (an older API) the device's own login decides, as in 07.18.
 */
export function RuntimeChip({ device: d, runtime: r }: { device: Device; runtime: RuntimeInfo }) {
  const state = runtimeAccountState(r, d.accountSources?.[r.id]);
  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border px-2 py-1 text-xs",
        !runtimeCanStart(state) && "opacity-60",
      )}
    >
      <RuntimeLogo runtime={r.id} className="size-4 rounded-[4px]" />
      {RUNTIMES[r.id].label}
      {r.version ? <span className="text-muted-foreground">{r.version}</span> : null}
      <CompatFlag device={d} runtime={r.id} />
      {state === "not_installed" ? (
        <span className="text-muted-foreground">· not installed</span>
      ) : state === "pool" ? (
        <>
          <Check className="size-3 text-success" aria-label={ORG_ACCOUNT_POOL_TEXT} />
          <span className="text-muted-foreground">· {ORG_ACCOUNT_POOL_TEXT}</span>
        </>
      ) : state === "own_login" ? (
        <Check className="size-3 text-success" aria-label="Signed in" />
      ) : (
        <span className="text-warning">· {runtimeAccountStateText(state)}</span>
      )}
    </span>
  );
}

/** 07.11 (D-04): "· older than supported" / "· can't run sessions" after a runtime's version, for every viewer. */
export function CompatFlag({ device, runtime }: { device: Device; runtime: RuntimeId }) {
  const flag = compatFlag(device.runtimeCompatibility?.[runtime]);
  return flag ? (
    <span data-testid="runtime-compat-flag" className={cn("whitespace-nowrap", flag.className)}>
      {flag.text}
    </span>
  ) : null;
}

/** Whose subscription a runtime on the device uses (D-06). */
const LOGIN: Record<RuntimeId, string> = { "claude-code": "Claude login", codex: "ChatGPT login" };

/**
 * Whose runtime subscription the device uses (D-06) and its Full access opt-in, which is set on the device itself
 * and only shown here (ADR-0012 §5). 07.16 (D-19, PD-18): on a headless server, also its Isolated server mark, set
 * only on the server (`ocw-runtime isolated-server on`) and shown here read-only. 07.22-19 (D-04): between the two,
 * whether members can create projects on it (`DeviceProjectsFact`).
 */
export function DeviceFacts({ device: d, owned }: { device: Device; owned: boolean }) {
  const whose = owned ? "your" : `${d.ownerName ?? "the owner"}'s`;
  // 07.18.1 (D-12): the pool or the device's own login, by the same rule as the chips.
  const served = d.runtimes
    .map((r) => ({ r, state: runtimeAccountState(r, d.accountSources?.[r.id]) }))
    .filter(({ state }) => runtimeCanStart(state));
  // 07.22-19 (D-04, R1): the New projects switch is the device owner's (`device.update`) or a Work Zone admin's; the
  // API decides each change again.
  const canManageWorkZone = useCan("work_zone.manage");
  const canChangeProjects = (d.viewerCan?.includes("device.update") ?? false) || canManageWorkZone;
  return (
    <div className="grid gap-3 border-t px-4 py-3">
      {served.length > 0 ? (
        <ul className="grid gap-1.5" data-testid="device-subscription" aria-label="Subscriptions used">
          {served.map(({ r, state }) => (
            <li key={r.id} className="flex items-center gap-2 text-sm">
              <RuntimeLogo runtime={r.id} className="size-4 shrink-0 rounded-[4px]" />
              <span className="min-w-0">
                {state === "pool"
                  ? `${RUNTIMES[r.id].label} runs on the organization's account pool`
                  : `${RUNTIMES[r.id].label} runs on ${whose} ${LOGIN[r.id]}`}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        className="flex items-start gap-2.5"
        data-testid="device-full-access"
        data-enabled={d.fullAccessOptIn}
      >
        <span
          data-testid="device-full-access-icon"
          className={cn(
            "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5",
            // The Badge warning pill colours: the icon keeps 3:1 in both themes (WINDOWS #197).
            d.fullAccessOptIn
              ? "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
              : "bg-muted text-muted-foreground",
          )}
        >
          {d.fullAccessOptIn ? <ShieldAlert /> : <ShieldCheck />}
        </span>
        <div className="grid min-w-0 flex-1 gap-0.5">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-sm">
            Full access
            <span className="inline-flex items-center gap-1 font-normal text-muted-foreground text-xs">
              <Lock className="size-3" aria-hidden /> Set on the device
            </span>
          </p>
          <p className="text-sm">
            {d.fullAccessOptIn ? (
              "On — enabled on this device by its owner"
            ) : (
              <>
                Off — enable it on the device (desktop app › Runtime › Allow Full access, or{" "}
                <code className="whitespace-nowrap rounded bg-muted px-1 py-0.5 font-mono text-[12px]">
                  ocw-runtime full-access on
                </code>
                )
              </>
            )}
          </p>
          <p className="text-muted-foreground text-xs">
            Recommended only on a dedicated machine: the agent can run any command and edit any file this
            computer's user can reach, without asking.
          </p>
        </div>
      </div>
      <DeviceProjectsFact device={d} canChange={canChangeProjects} />
      {canManageWorkZone && d.hostKind === "service" && d.scratchEnabled !== undefined ? (
        <ScratchDeviceSwitch device={d} />
      ) : null}
      {d.hostKind === "service" ? <IsolatedServerFact on={d.isolatedServer === true} /> : null}
      {d.hostKind === "service" ? (
        // ADR-0110: a fixed fact, true of every service host today (account-file key or v0.6.8 token).
        <p className="text-muted-foreground text-xs" data-testid="device-key-custody">
          {SERVICE_KEY_CUSTODY}
        </p>
      ) : null}
      {d.runtimeMaintenance ? <DeviceRuntimeUpdates device={d} /> : null}
    </div>
  );
}

export const SERVICE_KEY_CUSTODY =
  "This server keeps its device credential in a file owned by its service account.";

/**
 * The Isolated server fact (D-08, D-19, PD-18), in the Full access row's style: a fact the server reports about itself,
 * never a control (P5). Only headless servers report it and the API honours it only there.
 */
function IsolatedServerFact({ on }: { on: boolean }) {
  return (
    <div className="flex items-start gap-2.5" data-testid="device-isolated-server" data-enabled={on}>
      <span
        className={cn(
          "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5",
          // The same pairs as the Full access row (WINDOWS #197).
          on
            ? "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
            : "bg-muted text-muted-foreground",
        )}
      >
        {on ? <ShieldAlert /> : <ShieldCheck />}
      </span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-sm">
          Isolated server
          <span className="inline-flex items-center gap-1 font-normal text-muted-foreground text-xs">
            <Lock className="size-3" aria-hidden /> Set on the device
          </span>
        </p>
        <p className="text-sm">
          {on ? (
            "On — bots that read outside content may run Full access sessions here"
          ) : (
            <>
              Off — mark it on the server:{" "}
              <code className="whitespace-nowrap rounded bg-muted px-1 py-0.5 font-mono text-[12px]">
                ocw-runtime isolated-server on
              </code>
            </>
          )}
        </p>
        <p className="text-muted-foreground text-xs">
          Only for a server with nothing else on it: after a bot reads mail, web pages or files, it may still
          start sessions here that act without asking.
        </p>
      </div>
    </div>
  );
}

type AddTab = "desktop" | "cli" | "server";

const ADD_TABS = [
  ["desktop", "Desktop app", <Laptop key="d" />],
  ["cli", "Command line", <Terminal key="c" />],
  ["server", "Server", <Server key="s" />],
] as const;

function AddDeviceDialog({
  open,
  onOpenChange,
  initialTab = "desktop",
  onPairCode,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initialTab?: AddTab;
  /** The Server tab's Continue: the code the server shows, opened in the approve dialog. */
  onPairCode: (code: string) => void;
}) {
  const { apiUrl } = useRuntimeConfig();
  const [tab, setPicked] = useState<AddTab>(initialTab);
  const tabRefs = useRef<Partial<Record<AddTab, HTMLButtonElement | null>>>({});
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const ids = ADD_TABS.map(([id]) => id);
    const next = ids[(ids.indexOf(tab) + step + ids.length) % ids.length] ?? tab;
    setPicked(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="add-device-dialog" data-tab={tab}>
        <DialogHeader>
          <DialogTitle>Add a device</DialogTitle>
          <DialogDescription>
            Start pairing on the computer you control, then review its request here.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid min-w-0 grid-cols-1 gap-3">
          <div
            className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1"
            role="tablist"
            aria-label="How to pair"
            onKeyDown={onTabKey}
          >
            {ADD_TABS.map(([id, label, icon]) => (
              <button
                key={id}
                ref={(el) => {
                  tabRefs.current[id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={tab === id}
                // One tab stop for the list; the arrow keys move between tabs (WAI-ARIA tabs pattern).
                tabIndex={tab === id ? 0 : -1}
                onClick={() => setPicked(id)}
                data-testid={`add-device-tab-${id}`}
                className={cn(
                  "flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-md px-1 font-medium text-[13px] transition-colors sm:h-8 max-sm:[&_svg]:hidden [&_svg]:size-3.5 [&_svg]:shrink-0",
                  tab === id ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {icon}
                <span className="truncate">{label}</span>
              </button>
            ))}
          </div>

          {tab === "server" ? (
            <ServerSteps apiUrl={apiUrl} onContinue={onPairCode} />
          ) : (
            <DeviceSteps key={tab} tab={tab} apiUrl={apiUrl} onContinue={onPairCode} />
          )}
          <p className="text-muted-foreground text-xs">
            Sessions use the Claude Code or Codex login on that computer. File paths stay on the device.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} className="max-lg:h-11">
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeviceSteps({
  tab,
  apiUrl,
  onContinue,
}: {
  tab: "desktop" | "cli";
  apiUrl: string;
  onContinue: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {tab === "desktop" ? (
        <Steps
          steps={[
            "Open the Tandem desktop app on the computer you want to pair.",
            "Request pairing there, then choose Open in browser or paste its code below.",
          ]}
        />
      ) : (
        <>
          <Steps steps={["Run this command on the computer you want to pair."]} />
          <CopyLine
            text={`ocw-runtime enroll --server ${apiUrl.replace(/\/$/, "")}`}
            buttonClassName="max-lg:size-11"
            wrap
          />
          <Steps start={2} steps={["Enter the code printed by the runtime below."]} />
        </>
      )}
      <PairCodeField value={code} onChange={setCode} onSubmit={onContinue} />
      <p className="text-sm text-muted-foreground">
        Confirm the code and machine before you approve. The key checksum is an optional extra check.
      </p>
    </div>
  );
}

/**
 * Add a device › Server (07.12, D-01, D-02): install the runtime for this workspace, run `ocw-runtime setup`, then type
 * the code the server prints (or open the link it prints) to approve it. No one-time code is shown here.
 */
export function ServerSteps({ apiUrl, onContinue }: { apiUrl: string; onContinue: (code: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      <Steps steps={["On the server, as the account that will run it, install the runtime:"]} />
      <CopyLine
        text={runtimeInstallCommand(apiUrl)}
        testId="server-install-command"
        buttonClassName="max-lg:size-11"
        wrap
      />
      <Steps steps={["Pair it and install the service:"]} start={2} />
      <CopyLine
        text="ocw-runtime setup"
        testId="server-setup-command"
        buttonClassName="max-lg:size-11"
        wrap
      />
      <Steps steps={["Enter the code the server shows:"]} start={3} />
      <PairCodeField value={value} onChange={setValue} onSubmit={onContinue} label="Code the server shows" />
      <p className="text-muted-foreground text-xs">
        Needs Node 24 on the server. Linux or macOS. Opening the link the server prints works too. Confirm the
        code and machine before you approve; the key checksum is an optional extra check.
      </p>
    </div>
  );
}

function Steps({ steps, start = 1 }: { steps: ReactNode[]; start?: number }) {
  return (
    <ol className="grid gap-2">
      {steps.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static list
        <li key={i} className="flex gap-2.5 text-sm">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 font-medium text-[11px] text-primary">
            {i + start}
          </span>
          <span className="pt-px">{s}</span>
        </li>
      ))}
    </ol>
  );
}

export function ScratchDeviceSwitch({ device }: { device: Device }) {
  const policy = useWorkZonePolicy(true);
  const update = useUpdateDevice();
  const days = policy.data?.scratchRetentionDays;
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="grid gap-1">
        <label className="font-medium text-sm" htmlFor={"scratch-" + device.id}>
          Temporary folders
        </label>
        <p className="text-muted-foreground text-xs" id={"scratch-hint-" + device.id}>
          {device.supportsScratch ? (
            <>
              Lets people start sessions without a project on this server.
              {days ? ` Folders are deleted after ${days} ${days === 1 ? "day" : "days"}.` : ""}
            </>
          ) : (
            "Update the runtime on this server to use temporary folders."
          )}
        </p>
        {device.scratchEnabled ? (
          <p className="text-muted-foreground text-xs">{device.scratchCount ?? 0} temporary folders now</p>
        ) : null}
      </div>
      <Switch
        id={"scratch-" + device.id}
        data-testid="device-scratch"
        className="max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-3"
        checked={!!device.scratchEnabled}
        disabled={update.isPending || !device.supportsScratch}
        aria-describedby={"scratch-hint-" + device.id}
        onCheckedChange={(scratchEnabled) =>
          update.mutate(
            { id: device.id, scratchEnabled },
            { onError: (err) => toast.error(errorMessage(err)) },
          )
        }
      />
    </div>
  );
}
