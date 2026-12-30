"use client";

import {
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  type Device,
  NO_POOL_ACCOUNT_TEXT,
  ORG_ACCOUNT_POOL_TEXT,
  PERMISSION_MODE_HINTS,
  PERMISSION_MODE_LABELS,
  type RuntimeAccountState,
  runtimeAccountState,
  runtimeCanStart,
  UPDATE_FOR_POOL_TEXT,
  type WorkFinding,
  type WorkZoneProposalView as WorkZoneProposal,
  type WorkZoneStartBlock,
} from "@ocw/contracts";
import {
  FolderGit2,
  FolderX,
  Info,
  Laptop,
  Lock,
  type LucideIcon,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { appPath } from "@/lib/app-queries";
import { cn } from "@/lib/utils";
import { LongText } from "./long-text";
import { UntrustedText } from "./untrusted-text";

/**
 * The body of a Work Zone proposal review (Phase 07.5, D-03, APPROVE-03, UI-SPEC Surface 2 "Work Zone proposal
 * review", R8, R9): a fact strip that says in seconds what runs where and as whom (project, device with its live
 * state, runtime, and the mode, always Ask first), then the bot's full prompt as plain text and the two notes. The
 * decision footer and dialogs live in `approval-review.tsx`. Every value comes from the API's view for this viewer;
 * the device state is live from `useDevices()` (device presence on the org stream), falling back to the view.
 */

/**
 * The only mode a proposal starts in (UI-SPEC R8): the product's own name for `default`, never "Default", read from the
 * one contracts map (07.22 D-11). Lock is the mode's glyph everywhere it is shown.
 */
export const PROPOSAL_MODE = {
  value: "default",
  label: PERMISSION_MODE_LABELS.default,
  hint: PERMISSION_MODE_HINTS.default,
  icon: Lock,
} as const;

/** The hint as a continuation: "asks before it changes files or runs commands" (no capital, no full stop). */
const MODE_HINT = `${PROPOSAL_MODE.hint.charAt(0).toLowerCase()}${PROPOSAL_MODE.hint.slice(1).replace(/\.$/, "")}`;

/** The Start confirmation of the approvals list, whose row shows no prompt (07.22 D-11: "starts on Ask first"). */
export function proposalStartText(p: {
  runtime: string;
  bot: string;
  project: string;
  device: string;
}): string {
  return `${p.runtime} runs ${p.bot}'s prompt in ${p.project} on ${p.device}, as you. It starts on ${PROPOSAL_MODE.label}: it ${MODE_HINT}.`;
}

/** What the device cell says right now (UI-SPEC "Device cell"). */
export type DeviceStateKind =
  | "online"
  | "offline"
  | "sandbox_unavailable"
  | "signed_out"
  | "update_needed"
  | "no_account"
  | "not_shared";

type LiveDevice = Pick<Device, "status" | "runtimes" | "accountSources">;

/**
 * Where the proposal's runtime would get its account on the live device (07.18.1 D-12): the same rule as Settings ›
 * Devices, over the server's `accountSources`; without them (an older API), the device's own login. Null when the
 * viewer's device list does not know the device.
 */
export function runtimeAccountOf(
  view: Pick<WorkZoneProposal, "runtime">,
  live: LiveDevice | null | undefined,
): RuntimeAccountState | null {
  if (!live) return null;
  return runtimeAccountState(
    live.runtimes.find((r) => r.id === view.runtime.id),
    live.accountSources?.[view.runtime.id],
  );
}

/**
 * The device's state for this proposal, live when the viewer's device list knows it: not shared (the view says the
 * person may no longer use it, or it left their list), offline, the runtime unavailable (signed out, only an OCW
 * update away from the org pool, or no pool account ready with no fallback), or online. A runtime the org pool serves is online without a sign-in (D-12).
 */
export function deviceStateOf(
  view: Pick<WorkZoneProposal, "device" | "runtime">,
  live: LiveDevice | null | undefined,
  listed: boolean,
): DeviceStateKind {
  if (!view.device.usable || (listed && !live)) return "not_shared";
  const online = live ? live.status === "online" : view.device.online;
  if (!online) return "offline";
  const account = runtimeAccountOf(view, live);
  if (account === null) return view.runtime.available ? "online" : "signed_out";
  if (account === "sandbox_unavailable") return account;
  if (account === "update_needed") return "update_needed";
  // Review clients WR-05 (D-13): no pool account is ready and the policy allows no fallback to the device's login.
  if (account === "no_account") return "no_account";
  return runtimeCanStart(account) ? "online" : "signed_out";
}

/**
 * Why Start is unavailable now, in the server's order (`startBlocked`), with the device facts replaced by the live
 * ones: a device that comes back online enables Start without a reload, one that goes offline disables it at once.
 * The API decides again on Start whatever this says.
 */
export function liveStartBlock(
  view: Pick<WorkZoneProposal, "startBlocked" | "project">,
  device: DeviceStateKind,
  canDecide: boolean,
): WorkZoneStartBlock | null {
  if (!canDecide || view.startBlocked === "not_allowed") return "not_allowed";
  if (view.project.removed || view.startBlocked === "project_not_found") return "project_not_found";
  if (device === "not_shared" || view.startBlocked === "device_not_shared") return "device_not_shared";
  if (view.startBlocked === "not_in_project") return "not_in_project";
  if (view.startBlocked === "project_archived") return "project_archived";
  if (device === "offline") return "device_offline";
  if (device !== "online") {
    return "runtime_unavailable";
  }
  return view.startBlocked === "host_unavailable" ? "host_unavailable" : null;
}

/** ADR-0154: Start was pressed; the owner of the device decides, and nobody has to press anything again. */
export function waitingForOwnerText(owner: string, device: string): string {
  return `Waiting for ${owner} to allow it on ${device}. The session starts by itself when they do.`;
}

/** The start problems a person solves in Settings › Devices, on a device of their own. */
const DEVICE_SETTINGS_CODES: ReadonlySet<string> = new Set([
  "device_offline",
  "runtime_unavailable",
  "no_account",
]);
export const fixedInDeviceSettings = (code: string | null | undefined, ownDevice: boolean) =>
  ownDevice && DEVICE_SETTINGS_CODES.has(code ?? "");

/** The visible reason next to a disabled Start (UI-SPEC Copywriting › Work Zone proposal "Start unavailable"). */
export function startBlockedText(
  block: WorkZoneStartBlock,
  view: Pick<WorkZoneProposal, "device" | "runtime" | "project">,
  device?: DeviceStateKind | null,
): string {
  switch (block) {
    case "device_offline":
      return `${view.device.name} is offline. You can start it when the device is back.`;
    case "runtime_unavailable":
      // 07.18.1 (D-13): only an OCW update stands between this device and the org pool.
      if (device === "sandbox_unavailable") return CODEX_SANDBOX_UNAVAILABLE_MESSAGE;
      if (device === "update_needed") return UPDATE_FOR_POOL_TEXT;
      if (device === "no_account") return NO_POOL_ACCOUNT_TEXT;
      return `${view.runtime.label} isn't signed in on ${view.device.name}.`;
    case "device_not_shared":
      return `You can no longer use ${view.device.name}.`;
    case "project_not_found":
      return "This project was removed.";
    case "not_allowed":
      return "You can't start Work Zone sessions.";
    case "not_in_project":
      return `${view.project.name} belongs to a project you're not in. Ask one of its leads to add you.`;
    case "project_archived":
      return `${view.project.name} is archived. Ask one of its leads to restore it.`;
    case "host_unavailable":
      return `${view.device.name} can't take sessions from other people yet. Ask its owner to update or pair it again.`;
  }
}

/** The next step under a failed proposal. Nothing is broken when the device's owner did not allow it (ADR-0154). */
export function askAgainText(bot: string, code: string | null | undefined): string {
  return `Ask ${bot} again ${code?.startsWith("host_request_") ? "if you still need it" : "when it's fixed"}.`;
}

/** Why a Start failed, in words (UI-SPEC "Failed reasons"); never an API code. */
export function failedStartText(
  code: string | null | undefined,
  view: Pick<WorkZoneProposal, "device" | "runtime" | "project">,
): string {
  switch (code) {
    case "device_offline":
      return `${view.device.name} went offline before the session started.`;
    case "runtime_unavailable":
      return `${view.runtime.label} isn't available on ${view.device.name} any more.`;
    case "project_not_found":
      return "This project was removed.";
    case "device_not_shared":
      return `You can no longer use ${view.device.name}.`;
    case "settings_denied":
      return "Your organization doesn't allow this session's settings.";
    case "not_in_project":
      return `${view.project.name} belongs to a project you're not in.`;
    case "project_archived":
      return `${view.project.name} is archived.`;
    case "no_account":
      return `No account is ready for ${view.runtime.label} on ${view.device.name}.`;
    case "not_allowed":
      return "You can't start Work Zone sessions. An admin can change that.";
    case "host_unavailable":
      return `${view.device.name} can't take sessions from other people. Ask its owner to update or pair it again.`;
    case "host_consent_required":
      return `The owner of ${view.device.name} hasn't allowed sessions from you.`;
    case "host_request_rejected":
      return `The owner of ${view.device.name} declined this session.`;
    case "host_request_expired":
      return `The owner of ${view.device.name} didn't answer within 24 hours.`;
    case "host_request_withdrawn":
      return `The request to the owner of ${view.device.name} was withdrawn.`;
    default:
      return "Couldn't start the session.";
  }
}

const DEVICE_TEXT: Record<DeviceStateKind, (runtime: string) => string> = {
  online: () => "Online",
  offline: () => "Offline",
  sandbox_unavailable: () => "Codex sandbox unavailable",
  signed_out: (runtime) => `${runtime} isn't signed in`,
  update_needed: () => UPDATE_FOR_POOL_TEXT,
  no_account: () => NO_POOL_ACCOUNT_TEXT,
  not_shared: () => "Not shared with you any more",
};

/**
 * The device's state as words, with a 6 px dot for Online / Offline (UI-SPEC "Device cell"). The text always carries
 * the state; the dot is decoration (`aria-hidden`). Signed out reads amber, not shared red, both at AA.
 */
export function DeviceState({
  state,
  runtime,
  className,
}: {
  state: DeviceStateKind;
  runtime: string;
  className?: string;
}) {
  return (
    <span
      data-testid="device-state"
      data-state={state}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5",
        (state === "signed_out" ||
          state === "update_needed" ||
          state === "no_account" ||
          state === "sandbox_unavailable") &&
          "text-amber-800 dark:text-amber-300",
        state === "not_shared" && "text-red-700 dark:text-red-400",
        className,
      )}
    >
      {state === "online" || state === "offline" ? (
        <span
          aria-hidden
          className={cn(
            "inline-flex size-1.5 shrink-0 rounded-full",
            state === "online" ? "bg-emerald-500" : "bg-muted-foreground/50",
          )}
        />
      ) : null}
      <span className="min-w-0">{DEVICE_TEXT[state](runtime)}</span>
    </span>
  );
}

function FactCell({
  icon: Icon,
  term,
  value,
  detail,
  testId,
  tone,
}: {
  icon: LucideIcon;
  /** The cell's name for assistive tech ("Project", "Device", …): the `<dt>`, which carries the glyph. */
  term: string;
  value: ReactNode;
  detail: ReactNode;
  testId: string;
  tone?: "danger";
}) {
  // A `<dl>` group holds only `<dt>`/`<dd>` (axe definition-list): the glyph sits in the `<dt>` with the hidden term.
  return (
    <div
      data-testid={testId}
      className="grid min-w-0 grid-cols-[1rem_minmax(0,1fr)] content-start gap-x-3 gap-y-0.5 rounded-lg border bg-card p-4 shadow-xs dark:shadow-none max-sm:flex max-sm:min-h-14 max-sm:flex-wrap max-sm:content-center max-sm:items-center max-sm:gap-x-1.5 max-sm:py-2"
    >
      <dt className="row-span-2 pt-0.5 max-sm:mr-1.5 max-sm:pt-0">
        <Icon
          aria-hidden
          className={cn(
            "size-4",
            tone === "danger" ? "text-red-700 dark:text-red-400" : "text-muted-foreground",
          )}
        />
        <span className="sr-only">{term}</span>
      </dt>
      <dd className="min-w-0 break-words font-semibold text-sm">{value}</dd>
      <dd className="min-w-0 break-words text-muted-foreground text-xs">{detail}</dd>
    </div>
  );
}

const SECTION_TITLE = "font-semibold text-muted-foreground text-xs uppercase tracking-wider";

const PANEL = "whitespace-pre-wrap border px-4 py-3 leading-5";
/** ADR-0173: what a mini app's review found, before the prompt it wrote for the fix. Model text, never Markdown. */
function FindingSections({ finding }: { finding: WorkFinding }) {
  const part = (title: string, body: ReactNode) => (
    <section className="grid min-w-0 gap-1.5">
      <h2 className={SECTION_TITLE}>{title}</h2>
      <div className="min-w-0 whitespace-pre-wrap break-words text-sm leading-6">{body}</div>
    </section>
  );
  return (
    <div data-testid="work-zone-finding" className="grid min-w-0 gap-5">
      {part("Cause", <UntrustedText text={finding.cause} />)}
      {part("Plan", <UntrustedText text={finding.plan} />)}
      {finding.files.length
        ? part(
            "Files",
            <ul className="grid min-w-0 gap-1 font-mono text-xs">
              {finding.files.map((f) => (
                <li key={f} className="min-w-0 break-all">
                  <UntrustedText text={f} />
                </li>
              ))}
            </ul>,
          )
        : null}
      {part("Risk", <UntrustedText text={finding.risk} />)}
      <p className="text-muted-foreground text-xs">
        Asked in{" "}
        <Link
          href={appPath(finding.app.id)}
          data-testid="work-zone-finding-app"
          className="font-medium text-foreground underline underline-offset-4"
        >
          {finding.app.name}
        </Link>
        , in {finding.rows} {finding.rows === 1 ? "entry" : "entries"}.
      </p>
    </div>
  );
}

/**
 * The fact strip, what the person wrote apart from what the bot wrote (ADR-0181), and the notes. `device` is the live
 * state (see `deviceStateOf`). The prompt is the bot's text (untrusted model output): `UntrustedText`, so text nodes with its whitespace kept, revealed invisible characters
 * as chips, never Markdown, HTML or links (T-07.5-12-01, T-07.5-13-01).
 */
export function WorkZoneProposalView({
  view,
  device,
  account,
}: {
  view: WorkZoneProposal;
  device: DeviceStateKind;
  /** Where the runtime gets its account on the live device (`runtimeAccountOf`); absent = unknown. */
  account?: RuntimeAccountState | null;
}) {
  const bot = view.agent.displayName;
  return (
    <div data-testid="work-zone-proposal-body" className="@container grid min-w-0 gap-6">
      <dl
        aria-label="What runs where"
        data-testid="work-zone-facts"
        className="grid grid-cols-1 gap-3 @md:grid-cols-2 @3xl:grid-cols-4"
      >
        <FactCell
          testId="work-zone-fact-project"
          icon={view.project.removed ? FolderX : FolderGit2}
          tone={view.project.removed ? "danger" : undefined}
          term="Project"
          value={view.project.name}
          detail={
            view.project.removed ? (
              <span className="text-red-700 dark:text-red-400">This project was removed.</span>
            ) : (
              "project"
            )
          }
        />
        <FactCell
          testId="work-zone-fact-device"
          icon={Laptop}
          term="Device"
          value={view.device.name}
          detail={<DeviceState state={device} runtime={view.runtime.label} />}
        />
        <FactCell
          testId="work-zone-fact-runtime"
          icon={Sparkles}
          term="Runtime"
          value={view.runtime.label}
          detail={
            device === "sandbox_unavailable" ? (
              <span className="text-amber-800 dark:text-amber-300">Cannot start sessions</span>
            ) : device === "signed_out" ? (
              <span className="text-amber-800 dark:text-amber-300">isn't signed in</span>
            ) : device === "update_needed" ? (
              <span className="text-amber-800 dark:text-amber-300">{UPDATE_FOR_POOL_TEXT}</span>
            ) : device === "no_account" ? (
              <span className="text-amber-800 dark:text-amber-300">{NO_POOL_ACCOUNT_TEXT}</span>
            ) : account === "pool" ? (
              ORG_ACCOUNT_POOL_TEXT
            ) : (
              "signed in"
            )
          }
        />
        <FactCell
          testId="work-zone-fact-mode"
          icon={PROPOSAL_MODE.icon}
          term="Mode"
          value={PROPOSAL_MODE.label}
          detail={MODE_HINT}
        />
      </dl>

      {view.notices?.length ? (
        <ul data-testid="work-zone-notices" className="grid min-w-0 gap-2">
          {view.notices.map((text) => (
            <li
              key={text}
              className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-900 text-sm dark:text-amber-200"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0">{text}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {view.written?.length ? (
        <div className="grid min-w-0 gap-2">
          <h2 id="work-zone-written-title" className={SECTION_TITLE}>
            What you wrote
          </h2>
          <LongText
            labelledBy="work-zone-written-title"
            testId="work-zone-written"
            className={PANEL}
            maxHeight="max-h-60"
            more="Show all you wrote"
          >
            {view.written.map((text, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed copy of past messages, never reordered
              <p key={i} className="not-first:mt-3 not-first:border-t not-first:pt-3">
                <UntrustedText text={text} />
              </p>
            ))}
          </LongText>
        </div>
      ) : null}

      {view.finding ? <FindingSections finding={view.finding} /> : null}

      <div className="grid min-w-0 gap-2">
        <h2 id="work-zone-prompt-title" className={SECTION_TITLE}>
          What {bot} wrote
        </h2>
        <LongText
          labelledBy="work-zone-prompt-title"
          testId="work-zone-prompt"
          className={PANEL}
          maxHeight="max-h-[480px]"
          more="Show the whole order"
        >
          <UntrustedText text={view.prompt} />
        </LongText>
        <p data-testid="work-zone-written-by" className="text-muted-foreground text-xs">
          This is the whole order. Read it before starting: it runs on your device, as you.
        </p>
        <p className="flex items-start gap-1.5 text-muted-foreground text-xs">
          <Info aria-hidden className="mt-px size-3.5 shrink-0" />
          <span>Bots never choose Full access. You can change the mode after the session starts.</span>
        </p>
      </div>
    </div>
  );
}
