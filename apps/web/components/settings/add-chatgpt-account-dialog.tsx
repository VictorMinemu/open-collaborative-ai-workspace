"use client";

import {
  type CompleteServerChatgptSignInRequest,
  type Device,
  type DeviceSignIn,
  POOL_LIMITS,
  type PoolAccount,
  PoolLabel,
  type PoolSignInErrorCode,
  type ProviderAuthErrorCode,
  type ProviderAuthStatus,
  type ServerChatgptSignInStart,
  type StartServerChatgptSignInRequest,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  Copy,
  Globe,
  LogIn,
  type LucideIcon,
  RefreshCw,
  Server,
  Terminal,
} from "lucide-react";
import { type FormEvent, Fragment, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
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
import { Textarea } from "@/components/ui/textarea";
import { useCopy } from "@/hooks/use-copy";
import { accountLocationText, healthReasonText } from "@/lib/account-pool-format";
import {
  cancelBotPoolSignInMutation,
  cancelDeviceSignInMutation,
  forgetSignIn,
  onSignInConnected,
  useBotPoolSignIn,
  useCancelBotPoolSignIn,
  useCancelDeviceSignIn,
  useCompleteServerChatgptSignIn,
  useDeviceSignIn,
  useStartBotPoolSignIn,
  useStartDeviceSignIn,
  useStartServerChatgptSignIn,
} from "@/lib/account-pool-queries";
import { errorMessage, isApiError } from "@/lib/api";
import {
  type DesktopChatgptLoopbackPrepared,
  type DesktopChatgptLoopbackResult,
  desktopChatgptLoopback,
  useDesktop,
} from "@/lib/desktop";
import { cn } from "@/lib/utils";
import { useDevices } from "@/lib/workzone-queries";

/** 44 px touch targets below `md` (UI-SPEC: every control at 390). */
const TOUCH = "max-md:h-11";

export const WHERE_QUESTION = "Where will this account be used?";
const LABEL_HINT = "Usually the account's e-mail. Members see it.";

export type Where = "work_zone" | "bots" | "device";

const WHERE_OPTIONS: Array<{ value: Where; label: string; description: string; icon: LucideIcon }> = [
  // 07.18.1 (D-08): sealed on the server, served to Codex on every device through the model proxy.
  {
    value: "work_zone",
    label: "For the Work Zone",
    description: "Codex on every device, through the server. Also names chats. No sign-in on devices.",
    icon: Globe,
  },
  {
    value: "bots",
    label: "For bots",
    description: "Agents answer and name their chats with it. Signs in inside the bots runtime.",
    icon: Bot,
  },
  {
    value: "device",
    label: "On a device",
    description: "Work Zone sessions on one device. It can't answer for agents or name chats.",
    icon: Server,
  },
];

export interface DeviceChoice {
  id: string;
  name: string;
  /** Offline: nothing to do there now. */
  disabled: boolean;
  /** R3.2: a laptop this admin may not use: the dialog shows the command to run on it instead of Start. */
  command: boolean;
  reason: string | null;
}

/**
 * Live devices (07.18-19 R3.2): first those this admin may sign in on from here (an online server device, or a laptop
 * the admin owns or that is shared with them: `device.use`), then laptops that are not shared (the command to run on
 * them), then offline ones, disabled with the reason. The API decides again on Start.
 */
export function deviceChoices(devices: readonly Device[]): DeviceChoice[] {
  const choices = devices
    .filter((d) => d.revokedAt === null)
    .map((d): DeviceChoice => {
      if (d.status !== "online") {
        return { id: d.id, name: d.name, disabled: true, command: false, reason: "Offline" };
      }
      const command = d.hostKind !== "service" && !(d.viewerCan?.includes("device.use") ?? false);
      return {
        id: d.id,
        name: d.name,
        disabled: false,
        command,
        reason: command ? "Not shared with you" : null,
      };
    });
  const rank = (c: DeviceChoice) => (c.disabled ? 2 : c.command ? 1 : 0);
  return [...choices].sort((a, b) => rank(a) - rank(b));
}

/** A shell word: double quotes when nothing in it expands there, else single quotes. */
function shellQuote(value: string): string {
  if (!/["$`\\!]/.test(value)) return `"${value}"`;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * R3.2: the exact command that adds a ChatGPT account on the device itself (`ocw-runtime account add codex`, run as
 * the user the runtime runs as); null until there is a label to put in it.
 */
export function codexAddCommand(label: string): string | null {
  const parsed = PoolLabel.safeParse(label);
  if (!parsed.success) return null;
  return `ocw-runtime account add codex --label ${shellQuote(parsed.data)}`;
}

/** One sign-in as this dialog shows it, whichever route runs it. */
export interface SignInView {
  state: "starting" | "pending" | "connected" | "error";
  verificationUrl: string | null;
  userCode: string | null;
  expiresAt: string | null;
  error: { code: PoolSignInErrorCode | ProviderAuthErrorCode; message: string } | null;
}

export function viewOfDeviceSignIn(s: DeviceSignIn | null): SignInView | null {
  if (!s) return null;
  return {
    state: s.state,
    verificationUrl: s.verificationUrl,
    userCode: s.userCode,
    expiresAt: s.expiresAt,
    error: s.error,
  };
}

/** Only the flow this dialog started (the route is shared with Settings › Models); idle is nothing to show. */
export function viewOfBotSignIn(s: ProviderAuthStatus | null, flowId: string | null): SignInView | null {
  if (!s || !flowId || s.flowId !== flowId || s.state === "idle") return null;
  return {
    state: s.state,
    verificationUrl: s.verificationUrl,
    userCode: s.userCode,
    expiresAt: s.expiresAt,
    error: s.error,
  };
}

/** Every way a sign-in ends without an account, in plain words; `failed` keeps the API's own sentence. */
export function signInErrorText(
  code: PoolSignInErrorCode | ProviderAuthErrorCode,
  message: string,
  where: Where,
): string {
  switch (code) {
    case "expired":
      return "The code expired before it was used.";
    case "denied":
      return "The sign-in was declined.";
    case "cancelled":
      return "Sign-in cancelled.";
    case "device_offline":
      return "The device went offline. Check that it's running, then try again.";
    case "runtime_too_old":
      return "Update the Tandem runtime on this device, then try again.";
    case "cell_offline":
      return "The bots runtime is offline. Start it in Settings › Bots runtime, then try again.";
    case "unsupported":
      return where === "device"
        ? "Update Codex on this device and try again."
        : "ChatGPT doesn't allow sign-in with a code for this account.";
    case "failed":
      return message || "The sign-in did not finish. Try again.";
  }
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Ticks every second while `active` (the code's countdown). */
function useNow(active: boolean, fixed?: number): number {
  const [now, setNow] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (!active || fixed !== undefined) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active, fixed]);
  return fixed ?? now;
}

// ---- "For the Work Zone": the server's own Sign in with ChatGPT (07.18.1, D-08) ----

/**
 * What the admin reads for each refusal, in a member's Sign in with ChatGPT words; `restart` means the sign-in must
 * begin again from Continue with ChatGPT (the server already used or dropped the flow).
 */
const SERVER_ERRORS: Record<string, { text: string; restart: boolean }> = {
  invalid_redirect: {
    text: "That isn't the right address. Paste the full address that starts with http://127.0.0.1.",
    restart: false,
  },
  label_required: { text: "Type a label for the account.", restart: false },
  state_mismatch: {
    text: "That address belongs to an older sign-in. Continue with ChatGPT again and paste the new address.",
    restart: true,
  },
  signin_cancelled: {
    text: "The sign-in was cancelled in ChatGPT. Continue with ChatGPT to try again.",
    restart: true,
  },
  sign_in_expired: { text: "This sign-in expired. Continue with ChatGPT to start again.", restart: true },
  code_refused: {
    text: "ChatGPT didn't accept this sign-in. Continue with ChatGPT to try again.",
    restart: true,
  },
  plan_usage_disabled: {
    text: "This ChatGPT account doesn't allow plan usage for apps. Use another account.",
    restart: true,
  },
  chatgpt_unavailable: {
    text: "ChatGPT sign-in isn't reachable right now. Try again in a moment.",
    restart: true,
  },
};

/** A refusal in plain words; anything unknown keeps the API's own sentence and the flow. */
export function serverSignInError(err: unknown): { text: string; restart: boolean } {
  const known = isApiError(err) ? SERVER_ERRORS[err.code] : undefined;
  return known ?? { text: errorMessage(err), restart: false };
}

/** Why the desktop path handed over to pasting (the admin's own cancel needs no explanation). */
const DESKTOP_FALLBACK: Record<Exclude<DesktopChatgptLoopbackResult, { ok: true }>["reason"], string | null> =
  {
    cancelled: null,
    timeout: "The browser didn't come back in time. If you approved, paste the address from that tab.",
    invalid_url: "The app couldn't open ChatGPT's sign-in page. Open it from the link and paste the address.",
  };

type OpenWindow = (url: string, target: string, features?: string) => Window | null;

/**
 * Review clients IN-01: the sign-in page the API answered, only when it is an https URL without credentials in it
 * (or, outside a production build, the local fake on http://127.0.0.1 / localhost, as the desktop app allows in dev);
 * else null and nothing is opened or linked. The contract's `z.url()` alone accepts `javascript:` and `data:`.
 */
export function signInPageUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return raw;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return process.env.NODE_ENV !== "production" && url.protocol === "http:" && loopback ? raw : null;
}

/**
 * Web: the tab opens inside the click (no popup blocker, and no way back to this page: T-07.18.1-15-02), the API
 * answers OpenAI's page, and the tab goes there. A blocked tab opens the page afterwards; a refused start closes it.
 */
export async function startServerSignInInTab(
  open: OpenWindow,
  start: () => Promise<ServerChatgptSignInStart>,
): Promise<ServerChatgptSignInStart> {
  const tab = open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const r = await start();
    const page = signInPageUrl(r.authorizeUrl);
    if (!page) throw new Error("The app couldn't open ChatGPT's sign-in page: its address is not https.");
    if (tab && !tab.closed) tab.location.href = page;
    else open(page, "_blank", "noopener,noreferrer");
    return r;
  } catch (err) {
    tab?.close();
    throw err;
  }
}

interface Loopback {
  prepare(): Promise<DesktopChatgptLoopbackPrepared>;
  await(flowToken: string, authorizeUrl: string): Promise<DesktopChatgptLoopbackResult>;
  cancel(flowToken: string): Promise<void>;
}

/**
 * Desktop app: prepare the one-shot 127.0.0.1 listener → start on its port → wait for the browser → complete. Null when
 * the dialog closed meanwhile; `ok: false` hands over to pasting; an API refusal frees the listener and is rethrown.
 */
export async function runDesktopServerSignIn(
  lb: Loopback,
  calls: {
    start(body: StartServerChatgptSignInRequest): Promise<ServerChatgptSignInStart>;
    complete(body: CompleteServerChatgptSignInRequest): Promise<PoolAccount>;
  },
  target: { accountId: string | null; label: string },
  on: { waiting(token: string | null): void; flow(flow: ServerChatgptSignInStart): void; live(): boolean },
): Promise<
  | { ok: true; account: PoolAccount }
  | { ok: false; reason: Exclude<DesktopChatgptLoopbackResult, { ok: true }>["reason"] }
  | null
> {
  let token: string | null = null;
  try {
    const prepared = await lb.prepare();
    token = prepared.flowToken;
    on.waiting(token);
    const r = await calls.start({
      ...(target.accountId ? { accountId: target.accountId } : {}),
      redirectPort: prepared.port,
    });
    on.flow(r);
    const result = await lb.await(token, r.authorizeUrl);
    if (!on.live()) return null;
    on.waiting(null);
    if (!result.ok) return { ok: false, reason: result.reason };
    const account = await calls.complete({
      flowId: r.flowId,
      redirectUrl: result.redirectUrl,
      ...(target.accountId ? {} : { label: target.label }),
    });
    return { ok: true, account };
  } catch (err) {
    if (token) void lb.cancel(token).catch(() => undefined);
    throw err;
  }
}

/** What the server sign-in view shows (the tests render it from this). */
export interface ServerSignInState {
  flow: ServerChatgptSignInStart | null;
  address: string;
  error: string | null;
  /** The desktop listener waits for the browser. */
  waiting: boolean;
  /** The paste step is shown (the web, or the desktop path fell back). */
  pasting: boolean;
  starting: boolean;
  connecting: boolean;
}

/**
 * The member's Sign in with ChatGPT interaction (ADR-0017) against the pool's server routes: `begin` must run inside the
 * click (the web path opens the tab there). Closing the dialog frees a waiting desktop listener.
 */
function useServerChatgptSignIn({
  label,
  accountId,
  initialError,
  onConnected,
}: {
  label: string;
  accountId: string | null;
  initialError?: string;
  onConnected: (account: PoolAccount) => void;
}) {
  const start = useStartServerChatgptSignIn();
  const complete = useCompleteServerChatgptSignIn();
  const loopback = desktopChatgptLoopback(useDesktop());
  const [flow, setFlow] = useState<ServerChatgptSignInStart | null>(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [pasteFallback, setPasteFallback] = useState(false);
  const live = useRef({ mounted: true, waiting: null as string | null, loopback });
  live.current.loopback = loopback;
  const connected = useRef(onConnected);
  connected.current = onConnected;

  useEffect(() => {
    live.current.mounted = true;
    return () => {
      const { waiting: token, loopback: lb } = live.current;
      live.current.mounted = false;
      if (token) void lb?.cancel(token).catch(() => undefined);
    };
  }, []);

  function wait(token: string | null) {
    live.current.waiting = token;
    setWaiting(token);
  }

  function fail(err: unknown) {
    const e = serverSignInError(err);
    setError(e.text);
    if (e.restart) {
      setFlow(null);
      setAddress("");
    }
  }

  async function beginDesktop(lb: Loopback) {
    setError(null);
    try {
      const r = await runDesktopServerSignIn(
        lb,
        { start: start.mutateAsync, complete: complete.mutateAsync },
        { accountId, label: label.trim() },
        { waiting: wait, flow: setFlow, live: () => live.current.mounted },
      );
      if (!r) return;
      if (r.ok) return connected.current(r.account);
      setPasteFallback(true);
      setError(DESKTOP_FALLBACK[r.reason]);
    } catch (err) {
      if (!live.current.mounted) return;
      wait(null);
      setPasteFallback(true);
      fail(err);
    }
  }

  function begin() {
    if (loopback && !pasteFallback) {
      void beginDesktop(loopback);
      return;
    }
    setError(null);
    startServerSignInInTab(
      (url, target, features) => window.open(url, target, features),
      () => start.mutateAsync(accountId ? { accountId } : {}),
    ).then(
      (r) => {
        if (live.current.mounted) setFlow(r);
      },
      (err) => {
        if (live.current.mounted) setError(serverSignInError(err).text);
      },
    );
  }

  async function connect() {
    if (!flow || !address.trim()) return;
    setError(null);
    try {
      const account = await complete.mutateAsync({
        flowId: flow.flowId,
        redirectUrl: address.trim(),
        ...(accountId ? {} : { label: label.trim() }),
      });
      connected.current(account);
    } catch (err) {
      if (live.current.mounted) fail(err);
    }
  }

  const state: ServerSignInState = {
    flow,
    address,
    error,
    waiting: waiting !== null,
    pasting: !loopback || pasteFallback,
    starting: start.isPending,
    connecting: complete.isPending,
  };
  return {
    state,
    /** Past Continue with ChatGPT: the steps view replaces the form. */
    active: flow !== null || waiting !== null,
    begin,
    connect: () => void connect(),
    setAddress(value: string) {
      setAddress(value);
      // After a "start again" error there is no sign-in to complete: keep saying why Connect is off.
      if (error && flow) setError(null);
    },
    clearError: () => setError(null),
    cancelWaiting() {
      if (waiting) void loopback?.cancel(waiting).catch(() => undefined);
    },
  };
}

/**
 * Settings › Account pool › Add ChatGPT account (D-02, D-10): for the Work Zone (07.18.1 D-08: the server's own Sign in
 * with ChatGPT, as a member's; the account is sealed on the server and serves Codex on every device through the model
 * proxy), for bots (the sign-in runs inside the bots runtime) or on a server device (Codex's device code runs there). The dialog shows the verification link and the one-time code
 * and closes once the account is connected. Closing it while a sign-in runs cancels the sign-in, and the code leaves
 * the page (T-07.18-15-02). `reconnecting` (07.13.1.1.1, D-08): the same flow for one existing account, signed in
 * again where it lives (the bots runtime or its own device), never a second account.
 */
export function AddChatgptAccountDialog({
  open,
  onOpenChange,
  reconnecting = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reconnecting?: PoolAccount | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="add-chatgpt-account-dialog" className="sm:max-w-lg">
        {open ? <ChatgptAccountForm onDone={() => onOpenChange(false)} reconnecting={reconnecting} /> : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The whole flow; `initial` is only for tests that render a chosen state. `reconnecting` fixes where (the bots runtime,
 * or the account's own device) and the label, and sends the account's id with the start.
 */
export function ChatgptAccountForm({
  onDone,
  initial,
  reconnecting = null,
}: {
  onDone: () => void;
  initial?: { where?: Where; label?: string; deviceId?: string; serverError?: string };
  reconnecting?: PoolAccount | null;
}) {
  const qc = useQueryClient();
  const id = useId();
  const devices = useDevices();
  const startBot = useStartBotPoolSignIn();
  const startDevice = useStartDeviceSignIn();
  const cancelBot = useCancelBotPoolSignIn();
  const cancelDevice = useCancelDeviceSignIn();

  const fixedWhere: Where | null = reconnecting
    ? reconnecting.kind === "device_slot"
      ? "device"
      : reconnecting.kind === "server_chatgpt"
        ? "work_zone"
        : "bots"
    : null;
  const fixedDevice = reconnecting?.kind === "device_slot" ? reconnecting.device : null;
  const [where, setWhere] = useState<Where>(fixedWhere ?? initial?.where ?? "work_zone");
  const [label, setLabel] = useState(reconnecting?.label ?? initial?.label ?? "");
  const [picked, setPicked] = useState<string | null>(initial?.deviceId ?? null);
  const [signing, setSigning] = useState(false);
  const [flowId, setFlowId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const choices = deviceChoices(devices.data ?? []);
  const usable = choices.filter((c) => !c.disabled);
  const deviceId = reconnecting
    ? (fixedDevice?.id ?? null)
    : picked && usable.some((c) => c.id === picked)
      ? picked
      : (usable[0]?.id ?? null);
  const chosen = choices.find((c) => c.id === deviceId) ?? null;
  const deviceName = fixedDevice?.name ?? chosen?.name ?? "the device";
  // R3.2: a laptop not shared with this admin gets the command to run there, not a sign-in from here. Never for a
  // Reconnect: that command adds a new account; the API decides whether this admin may sign in on the device.
  const byCommand = !reconnecting && where === "device" && chosen?.command === true;
  const deviceOffline = reconnecting?.kind === "device_slot" && !fixedDevice?.online;
  const command = byCommand ? codexAddCommand(label) : null;
  const server = useServerChatgptSignIn({
    label,
    accountId: reconnecting?.id ?? null,
    initialError: initial?.serverError,
    onConnected: () => {
      if (reconnecting) {
        toast.success("ChatGPT account reconnected", { description: "It's back in the rotation." });
      } else {
        toast.success("ChatGPT account added", { description: "It's in the pool and ready to use." });
      }
      onDone();
    },
  });

  const botFlow = useBotPoolSignIn(signing && where === "bots");
  const deviceFlow = useDeviceSignIn(deviceId, signing && where === "device");
  const view =
    where === "bots"
      ? viewOfBotSignIn(botFlow.data ?? null, flowId)
      : viewOfDeviceSignIn(deviceFlow.data ?? null);
  const shown: SignInView = view ?? {
    state: "starting",
    verificationUrl: null,
    userCode: null,
    expiresAt: null,
    error: null,
  };
  const running = signing && (shown.state === "starting" || shown.state === "pending");
  const starting = startBot.isPending || startDevice.isPending || server.state.starting;
  const labelOk = PoolLabel.safeParse(label).success;
  const canStart =
    labelOk &&
    (where === "bots" || where === "work_zone" || (deviceId !== null && !byCommand && !deviceOffline)) &&
    !starting;
  const workZone = where === "work_zone";
  const startText = workZone ? "Continue with ChatGPT" : "Start sign-in";

  // Closing the dialog mid-flow (Escape, the X, the backdrop) cancels the sign-in and drops the code.
  const live = useRef({ running, where, deviceId, stopped: false, reconnect: !!reconnecting });
  live.current = { ...live.current, running, where, deviceId };
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(
    () => () => {
      const { running: wasRunning, where: w, deviceId: d, stopped } = live.current;
      if (wasRunning && !stopped) {
        const cancel =
          w === "bots"
            ? cancelBotPoolSignInMutation(qc).mutationFn()
            : d
              ? cancelDeviceSignInMutation(qc).mutationFn(d)
              : null;
        void cancel?.catch(() => undefined);
      }
      forgetSignIn(qc, d);
    },
    [qc],
  );

  const connected = signing && shown.state === "connected";
  useEffect(() => {
    if (!connected) return;
    onSignInConnected(qc);
    if (live.current.reconnect) {
      toast.success("ChatGPT account reconnected", { description: "It's back in the rotation." });
    } else {
      toast.success("ChatGPT account added", { description: "It's in the pool and ready to use." });
    }
    const t = setTimeout(() => done.current(), 1200);
    return () => clearTimeout(t);
  }, [connected, qc]);

  async function start(restart = false) {
    setStartError(null);
    try {
      const accountId = reconnecting ? { accountId: reconnecting.id } : {};
      if (where === "bots") {
        const status = await startBot.mutateAsync({
          label: label.trim(),
          ...accountId,
          ...(restart ? { restart } : {}),
        });
        setFlowId(status.flowId);
      } else if (deviceId) {
        await startDevice.mutateAsync({ deviceId, label: label.trim(), ...accountId });
      }
      setSigning(true);
    } catch (err) {
      setSigning(false);
      setStartError(errorMessage(err));
    }
  }

  async function cancel() {
    live.current.stopped = true;
    try {
      if (where === "bots") await cancelBot.mutateAsync();
      else if (deviceId) await cancelDevice.mutateAsync(deviceId);
    } catch {
      // The sign-in ends on its own when its code expires.
    }
    onDone();
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!canStart) return;
    // Inside the click: the web path opens ChatGPT's tab before the API answers.
    if (workZone) server.begin();
    else void start();
  }

  const serverError =
    workZone && server.state.error ? (
      <p role="alert" className="text-destructive text-sm" data-testid="chatgpt-server-error">
        {server.state.error}
      </p>
    ) : null;

  if (workZone && server.active) {
    return (
      <ServerChatgptFlow
        title={reconnecting ? `Reconnect “${reconnecting.label}”` : `Sign in ${label.trim()}`}
        description={
          reconnecting
            ? "Sealed on the server. Sign in with the same ChatGPT account."
            : "Sealed on the server. Use the ChatGPT account you want to add."
        }
        state={server.state}
        onAddress={server.setAddress}
        onCancelWaiting={server.cancelWaiting}
        onConnect={server.connect}
        onCancel={onDone}
      />
    );
  }

  if (signing) {
    return (
      <div className="flex min-h-0 flex-col">
        <DialogHeader>
          <DialogTitle>
            {reconnecting ? `Reconnect “${reconnecting.label}”` : `Sign in ${label.trim()}`}
          </DialogTitle>
          <DialogDescription>
            {where === "bots" ? "In the bots runtime." : `On ${deviceName}.`}{" "}
            {reconnecting
              ? "Sign in with the same ChatGPT account."
              : "Use the ChatGPT account you want to add."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <SignInCodeView
            view={shown}
            where={where}
            cancelling={cancelBot.isPending || cancelDevice.isPending}
            retrying={starting}
            onCancel={() => void cancel()}
            onRetry={() => void start(true)}
          />
        </DialogBody>
        {running ? null : (
          <DialogFooter>
            <Button variant="outline" onClick={onDone} className={TOUCH} data-testid="chatgpt-sign-in-close">
              Close
            </Button>
          </DialogFooter>
        )}
      </div>
    );
  }

  if (reconnecting) {
    return (
      <form onSubmit={submit} noValidate className="flex min-h-0 flex-col">
        <DialogHeader>
          <DialogTitle>Reconnect “{reconnecting.label}”</DialogTitle>
          <DialogDescription>
            Sign the same ChatGPT account in again. It keeps its place and settings in the pool.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid gap-4">
          <ReconnectTarget account={reconnecting} />
          {deviceOffline ? (
            <p className="rounded-xl border border-dashed px-3 py-3 text-muted-foreground text-sm">
              {deviceName} is offline. Start the Tandem runtime there, then try again.
            </p>
          ) : null}
          {startError ? (
            <p role="alert" className="text-destructive text-sm" data-testid="chatgpt-reconnect-error">
              {startError}
            </p>
          ) : null}
          {serverError}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onDone} className={TOUCH}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canStart} className={TOUCH} data-testid="chatgpt-account-start">
            {starting ? <Spinner /> : <LogIn />}
            {startText}
          </Button>
        </DialogFooter>
      </form>
    );
  }

  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Add ChatGPT account</DialogTitle>
        <DialogDescription>
          A ChatGPT Plus, Pro or Business subscription the organization can use.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="grid gap-5">
        <fieldset className="grid gap-2">
          <legend className="mb-2 font-medium text-sm">{WHERE_QUESTION}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {WHERE_OPTIONS.map((o) => {
              const on = where === o.value;
              return (
                <label
                  key={o.value}
                  data-testid={`chatgpt-where-${o.value}`}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-xl border bg-card p-3.5 shadow-xs transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/40",
                    // The Work Zone option spans the row; bots and a device share the next one.
                    o.value === "work_zone" && "sm:col-span-2",
                    on && "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30",
                  )}
                >
                  <input
                    type="radio"
                    name={`${id}-where`}
                    value={o.value}
                    checked={on}
                    onChange={() => {
                      setWhere(o.value);
                      setStartError(null);
                      server.clearError();
                    }}
                    className="sr-only"
                  />
                  <o.icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0">
                    <span className="block font-medium text-sm">{o.label}</span>
                    <span className="mt-0.5 block text-muted-foreground text-xs leading-snug">
                      {o.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {where === "device" ? (
          <fieldset className="grid gap-2" data-testid="chatgpt-devices">
            <legend className="mb-2 font-medium text-sm">Device</legend>
            {devices.isPending ? (
              <p className="text-muted-foreground text-sm">Loading devices…</p>
            ) : usable.length === 0 ? (
              <p className="rounded-xl border border-dashed px-3 py-3 text-muted-foreground text-sm">
                No device is online. Start the Tandem runtime on a server or a computer, then come back
                (Settings › Devices).
              </p>
            ) : null}
            {choices.length > 0 ? (
              <div className="grid gap-1.5">
                {choices.map((c) => (
                  <label
                    key={c.id}
                    className={cn(
                      "flex min-h-11 items-center gap-3 rounded-lg border px-3 py-2 text-sm has-focus-visible:ring-[3px] has-focus-visible:ring-ring/40",
                      c.disabled ? "cursor-not-allowed bg-muted/30 text-muted-foreground" : "cursor-pointer",
                      c.id === deviceId && "border-primary/50 bg-brand-soft/40",
                    )}
                  >
                    <input
                      type="radio"
                      name={`${id}-device`}
                      value={c.id}
                      checked={c.id === deviceId}
                      disabled={c.disabled}
                      onChange={() => setPicked(c.id)}
                      className="size-4 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                    {c.reason ? <span className="shrink-0 text-xs">{c.reason}</span> : null}
                  </label>
                ))}
              </div>
            ) : null}
          </fieldset>
        ) : null}

        <FormField id={`${id}-label`} label="Label" hint={LABEL_HINT} error={startError ?? undefined}>
          <Input
            id={`${id}-label`}
            type="text"
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
              setStartError(null);
              server.clearError();
            }}
            maxLength={POOL_LIMITS.labelMax}
            placeholder="ops@acme.com"
            autoComplete="off"
            aria-invalid={!!startError}
            aria-describedby={describedBy(`${id}-label`, startError ?? undefined, LABEL_HINT)}
            className={TOUCH}
            data-testid="chatgpt-account-label"
          />
        </FormField>
        {byCommand ? <DeviceCommand deviceName={deviceName} command={command} /> : null}
        {serverError}
      </DialogBody>
      <DialogFooter>
        {byCommand ? (
          <Button type="button" onClick={onDone} className={TOUCH} data-testid="chatgpt-command-done">
            Done
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onDone} className={TOUCH}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canStart} className={TOUCH} data-testid="chatgpt-account-start">
              {starting ? <Spinner /> : <LogIn />}
              {startText}
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  );
}

/**
 * "For the Work Zone" after Continue with ChatGPT (07.18.1 D-08): ChatGPT's tab is open, then the admin pastes the
 * 127.0.0.1 address it ends on; in the desktop app the browser comes back by itself, with pasting as the way out.
 */
export function ServerChatgptFlow({
  title,
  description,
  state: s,
  onAddress,
  onCancelWaiting,
  onConnect,
  onCancel,
}: {
  title: string;
  description?: string;
  state: ServerSignInState;
  onAddress: (value: string) => void;
  onCancelWaiting: () => void;
  onConnect: () => void;
  onCancel: () => void;
}) {
  const inputId = useId();
  const errorId = useId();
  const error = s.error ? (
    <p id={errorId} role="alert" className="text-destructive text-sm" data-testid="chatgpt-server-error">
      {s.error}
    </p>
  ) : null;
  return (
    <div className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      <DialogBody className="grid gap-4">
        <ol className="grid gap-4">
          <li className="grid gap-2">
            <span className="flex items-center gap-2 font-medium text-sm">
              <StepNumber n={1} /> Sign in to ChatGPT
            </span>
            {s.waiting ? (
              <div
                role="status"
                data-testid="chatgpt-server-waiting"
                className="flex flex-wrap items-center gap-x-3 gap-y-2 text-muted-foreground text-sm"
              >
                <span className="flex items-center gap-2">
                  <Spinner />
                  Waiting for ChatGPT in your browser…
                </span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={onCancelWaiting}
                  className="h-auto px-0 font-medium text-foreground max-md:min-h-11"
                >
                  Paste the address instead
                </Button>
              </div>
            ) : s.flow && signInPageUrl(s.flow.authorizeUrl) ? (
              <p className="text-muted-foreground text-sm">
                ChatGPT opened in a new tab.{" "}
                <a
                  href={signInPageUrl(s.flow.authorizeUrl) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-2 hover:underline"
                >
                  Open it again
                  <ArrowUpRight aria-hidden className="size-3" />
                </a>
              </p>
            ) : null}
          </li>
          {s.pasting ? (
            <li className="grid gap-2">
              <label htmlFor={inputId} className="flex items-center gap-2 font-medium text-sm">
                <StepNumber n={2} /> Paste the address from that tab
              </label>
              <p className="text-muted-foreground text-sm leading-relaxed">
                After you approve, the tab shows a page that can't be reached at{" "}
                <span className="font-mono text-[12.5px] text-foreground">127.0.0.1</span>. That's expected:
                copy the full address from its address bar and paste it here.
              </p>
              <Textarea
                id={inputId}
                data-testid="chatgpt-redirect-input"
                value={s.address}
                onChange={(e) => onAddress(e.target.value)}
                placeholder="http://127.0.0.1:1455/auth/callback?code=…"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                rows={3}
                aria-invalid={s.error ? true : undefined}
                aria-describedby={s.error ? errorId : undefined}
                className="min-h-20 resize-none break-all font-mono text-[12.5px]"
              />
              {error}
            </li>
          ) : null}
        </ol>
        {s.pasting ? null : error}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={s.connecting} className={TOUCH}>
          Cancel
        </Button>
        {s.pasting ? (
          <Button
            type="button"
            onClick={onConnect}
            disabled={!s.flow || !s.address.trim() || s.connecting || s.waiting}
            className={TOUCH}
            data-testid="chatgpt-server-connect"
          >
            {s.connecting ? <Spinner /> : null}
            Connect
          </Button>
        ) : null}
      </DialogFooter>
    </div>
  );
}

/** The account a Reconnect signs in again: its label, where it lives and why it needs it. */
function ReconnectTarget({ account: a }: { account: PoolAccount }) {
  const Icon = a.kind === "device_slot" ? Server : a.kind === "server_chatgpt" ? Globe : Bot;
  const reason = healthReasonText(a.needsSignInReason);
  return (
    <div
      className="flex min-w-0 items-start gap-3 rounded-xl border bg-muted/30 p-3.5 text-sm"
      data-testid="chatgpt-reconnect-target"
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0 gap-0.5">
        <span className="truncate font-medium">{a.label}</span>
        <span className="text-muted-foreground text-xs">
          {accountLocationText(a)}
          {reason ? <span className="text-destructive"> · {reason}</span> : null}
        </span>
      </span>
    </div>
  );
}

/**
 * R3.2: the command for a laptop this admin may not sign in on from here. It runs there as the user the runtime runs
 * as; the account then appears in the pool turned off, for an admin to turn on.
 */
function DeviceCommand({ deviceName, command }: { deviceName: string; command: string | null }) {
  const { copy, copied } = useCopy();
  // Lines break only between words, never after a hyphen of `ocw-runtime` or `--label` (copied text is unchanged).
  const words = command?.split(/ (?=--label )/u) ?? [];
  return (
    <div
      className="grid min-w-0 gap-2.5 rounded-xl border bg-muted/30 p-3.5 text-sm"
      data-testid="chatgpt-device-command"
    >
      <p className="flex items-start gap-2.5 leading-relaxed">
        <Terminal aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="font-medium">Run this on {deviceName}.</span>{" "}
          <span className="text-muted-foreground">
            Its owner hasn't shared it with you, so the sign-in runs there.
          </span>
        </span>
      </p>
      {command ? (
        <div
          className="flex items-center gap-2 rounded-lg border bg-background py-1.5 pr-1.5 pl-3"
          data-testid="chatgpt-command-line"
        >
          <code className="scrollbar-thin min-w-0 flex-1 overflow-x-auto py-1 font-mono text-[12.5px] leading-relaxed">
            {words.map((w, i) => (
              <Fragment key={w}>
                {i > 0 ? " " : null}
                <span className="whitespace-nowrap">{w}</span>
              </Fragment>
            ))}
          </code>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Copy command"
            className="max-md:size-11"
            onClick={() => void copy(command).catch(() => toast.error("Could not copy the command"))}
          >
            {copied === command ? <Check className="text-success" /> : <Copy />}
          </Button>
        </div>
      ) : (
        <p className="rounded-lg border border-dashed px-3 py-2 text-muted-foreground text-xs">
          Type a label first.
        </p>
      )}
      <p className="text-muted-foreground text-xs leading-snug">
        It arrives off. Turn it on here once it's listed.
      </p>
    </div>
  );
}

/** The device-code view (as on Settings › Models): starting, the link and the code, connected, or the error. */
export function SignInCodeView({
  view,
  where,
  now: fixedNow,
  cancelling = false,
  retrying = false,
  onCancel,
  onRetry,
}: {
  view: SignInView;
  where: Where;
  /** Tests pin the clock; the page ticks every second. */
  now?: number;
  cancelling?: boolean;
  retrying?: boolean;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const pending = view.state === "pending" && !!view.userCode && !!view.verificationUrl;
  const now = useNow(pending, fixedNow);
  const { copy, copied } = useCopy();

  async function copyText(value: string, what: string) {
    try {
      await copy(value);
    } catch {
      toast.error(`Could not copy the ${what}`);
    }
  }

  if (view.state === "connected") {
    return (
      <div
        data-testid="chatgpt-sign-in-connected"
        className="flex items-center gap-3 rounded-xl border border-success/30 bg-success/5 px-4 py-4 text-sm"
        aria-live="polite"
      >
        <Check aria-hidden className="size-5 shrink-0 text-success" />
        <p className="min-w-0">
          <span className="font-medium">Connected.</span>{" "}
          <span className="text-muted-foreground">The account is in the pool.</span>
        </p>
      </div>
    );
  }

  if (view.state === "error") {
    return (
      <div
        data-testid="chatgpt-sign-in-error"
        role="alert"
        className="grid gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-4 text-sm sm:flex sm:items-center"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
          <span>
            {view.error ? signInErrorText(view.error.code, view.error.message, where) : "Sign-in failed."}
          </span>
        </span>
        <Button
          size="sm"
          onClick={onRetry}
          disabled={retrying}
          className={TOUCH}
          data-testid="chatgpt-sign-in-retry"
        >
          {retrying ? <Spinner /> : <RefreshCw />} Try again
        </Button>
      </div>
    );
  }

  if (!pending) {
    return (
      <div
        className="flex items-center gap-3 rounded-xl border bg-brand-soft/30 px-4 py-4 text-sm"
        data-testid="chatgpt-sign-in-starting"
      >
        <Spinner className="text-primary" />
        <p className="min-w-0 flex-1 text-muted-foreground" aria-live="polite">
          {where === "bots"
            ? "Asking the bots runtime for a sign-in code…"
            : "Asking the device for a sign-in code…"}
        </p>
        <Button
          size="sm"
          variant="ghost"
          onClick={onCancel}
          disabled={cancelling}
          className={TOUCH}
          data-testid="chatgpt-sign-in-cancel"
        >
          Cancel
        </Button>
      </div>
    );
  }

  const url = view.verificationUrl ?? "";
  const code = view.userCode ?? "";
  const left = view.expiresAt ? new Date(view.expiresAt).getTime() - now : null;
  return (
    <div className="grid gap-4" data-testid="chatgpt-sign-in-pending">
      <ol className="grid gap-4">
        <li className="grid gap-2">
          <span className="flex items-center gap-2 font-medium text-sm">
            <StepNumber n={1} /> Open the sign-in page
          </span>
          <div className="flex items-center gap-1.5">
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-lg border bg-background px-3 font-mono text-[12.5px] hover:border-primary/40 md:h-9"
              data-testid="chatgpt-verification-url"
            >
              <span className="truncate">{url.replace(/^https?:\/\//, "")}</span>
              <ArrowUpRight aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
            </a>
            <Button
              variant="outline"
              size="icon"
              className="size-11 md:size-9"
              aria-label="Copy the sign-in link"
              onClick={() => void copyText(url, "link")}
            >
              {copied === url ? <Check className="text-success" /> : <Copy />}
            </Button>
          </div>
        </li>
        <li className="grid gap-2">
          <span className="flex items-center gap-2 font-medium text-sm">
            <StepNumber n={2} /> Enter this code
          </span>
          <div className="flex items-center gap-1.5">
            <code
              className="flex h-12 min-w-0 flex-1 items-center justify-center rounded-lg border border-primary/30 bg-background px-3 font-mono font-semibold text-xl tracking-[0.18em]"
              data-testid="chatgpt-user-code"
            >
              {code}
            </code>
            <Button
              variant="outline"
              className="h-12"
              onClick={() => void copyText(code, "code")}
              data-testid="chatgpt-copy-code"
            >
              {copied === code ? <Check className="text-success" /> : <Copy />}
              {copied === code ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs" data-testid="chatgpt-code-expiry">
            {left !== null && left > 0 ? `Expires in ${formatCountdown(left)}` : "Expired"} · works once,
            never share it
          </p>
        </li>
      </ol>
      <div className="flex items-center gap-3 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
        <span aria-hidden className="relative flex size-2.5 shrink-0">
          <span className="absolute inset-0 animate-ping rounded-full bg-primary opacity-60 motion-reduce:animate-none" />
          <span className="relative size-2.5 rounded-full bg-primary" />
        </span>
        <p className="min-w-0 flex-1 text-muted-foreground" aria-live="polite">
          Waiting for the sign-in… this updates by itself.
        </p>
        <Button
          size="sm"
          variant="ghost"
          onClick={onCancel}
          disabled={cancelling}
          className={TOUCH}
          data-testid="chatgpt-sign-in-cancel"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function StepNumber({ n }: { n: number }) {
  return (
    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-[11px] text-primary-foreground">
      {n}
    </span>
  );
}
