"use client";
import type { ConnectLanguage, PersonalAttention, PersonalLinkView } from "@ocw/contracts";
import { Hourglass, QrCode, RefreshCw, Smartphone, TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useIsDesktop, useMediaQuery } from "@/hooks/use-media-query";
import { cancelPair, PairQr, type PairStatus } from "../pair-qr";
import { PERSONAL_WA_COPY, type PersonalWaCopyKey } from "../personal-copy";
import {
  invalidatePersonalStatus,
  type PairIssue,
  PERSONAL_BASE,
  type PersonalPair,
  pairIssue,
  readPersonalStatus,
  useCode,
  usePair,
  usePersonalStatus,
} from "./api";
import { copyThenReset, PairCode, PairCodeDisplay, useNow } from "./pair-code";

/**
 * Phase 34 (D-01, UI-SPEC § 2, W4): linking the member's own WhatsApp. A bottom sheet below 768 px (number first: a
 * phone cannot scan its own screen), a dialog from 768 px (QR first with a fine pointer, number first on a tablet).
 * Both tabs are always there. The QR is removed and the pair cancelled when the page is left (`PairQr`); the pairing
 * code stays so the member can switch to WhatsApp on the same phone. Leaving the flow without linking cancels the pair.
 */

export type FlowMethod = "qr" | "code";
export type FlowIssue = PairIssue | "expired" | "noDeviceSlot";
export type FlowPair = PersonalPair & { method: FlowMethod };
export type FlowPhase = "idle" | "starting" | "waiting" | "hidden" | "issue" | "linked";
export type FlowState = {
  method: FlowMethod;
  phase: FlowPhase;
  pair: FlowPair | null;
  issue: FlowIssue | null;
};
export type FlowAction =
  | { type: "tab"; method: FlowMethod }
  | { type: "start" }
  | { type: "started"; pair: FlowPair }
  | { type: "left"; now: number }
  | { type: "hide" }
  | { type: "expired" }
  | { type: "issue"; issue: FlowIssue }
  | { type: "reset" }
  | { type: "linked" };

/** The container and the first tab for a viewport (UI-SPEC § 2.1), and whether the QR tab points to the number. */
export function linkLayout({ desktop, coarse }: { desktop: boolean; coarse: boolean }) {
  return {
    container: desktop ? ("dialog" as const) : ("sheet" as const),
    method: desktop && !coarse ? ("qr" as const) : ("code" as const),
    phoneHint: !desktop && coarse,
  };
}

export const initialFlow = (method: FlowMethod): FlowState => ({
  method,
  phase: "idle",
  pair: null,
  issue: null,
});

export function flowReducer(s: FlowState, a: FlowAction): FlowState {
  switch (a.type) {
    case "tab":
      return initialFlow(a.method);
    case "start":
      return { ...s, phase: "starting", issue: null };
    case "started":
      return { ...s, phase: "waiting", pair: a.pair, issue: null };
    case "left":
      // Only the QR hides when the page is left; the pairing code stays on screen (the W4 exception).
      if (s.phase !== "waiting" || s.pair?.method !== "qr") return s;
      return a.now >= Date.parse(s.pair.expiresAt)
        ? { ...s, phase: "issue", issue: "expired", pair: null }
        : { ...s, phase: "hidden", pair: null };
    case "hide":
      return { ...s, phase: "hidden", pair: null };
    case "expired":
      return s.pair ? { ...s, phase: "issue", issue: "expired", pair: null } : s;
    case "issue":
      return { ...s, phase: "issue", issue: a.issue, pair: null };
    case "reset":
      return initialFlow(s.method);
    case "linked":
      return { ...s, phase: "linked" };
  }
}

/**
 * The member's link, for an open pair started at `revision`: linked once the phone accepted, `pairing` while the
 * server waits, `stale` once a newer revision replaced it (an older one is only a late poll), `lost` when it dropped.
 */
export function personalPairStatus(link: PersonalLinkView | null, revision: number): PairStatus {
  if (!link) return "stale";
  if (link.status === "syncing" || link.status === "connected") return "linked";
  if (link.revision > revision) return "stale";
  if (link.revision < revision) return "waiting";
  if (link.status === "pairing") return "pairing";
  if (link.status === "attention" || link.status === "disconnected") return "lost";
  return "waiting";
}

/** A dropped pairing's reason, in the flow's words. `already_linked` never says where. */
export function attentionIssue(attention: PersonalAttention | null): FlowIssue {
  switch (attention) {
    case "already_linked":
    case "different_account":
      return "alreadyLinked";
    case "no_device_slot":
      return "noDeviceSlot";
    case "unavailable":
      return "unavailable";
    case "expired":
      return "expired";
    default:
      return "failed";
  }
}

/** Why the server refused to go on with a QR pairing: the link's own reason, read now. */
export async function qrFailure(read = readPersonalStatus): Promise<FlowIssue> {
  const status = await read().catch(() => null);
  return attentionIssue(status?.link?.attention ?? null);
}

type IssueAction = "flow.retry" | "flow.getAnother" | "flow.qrNew" | "flow.useQr";
/** The sentence, the one button (or none) and how long that button waits, per issue (UI-SPEC § 2.4, 34-07 limits). */
export function issueView(
  issue: FlowIssue,
  method: FlowMethod,
): { key: PersonalWaCopyKey; action: IssueAction | null; lockMs: number } {
  const again: IssueAction = method === "qr" ? "flow.qrNew" : "flow.getAnother";
  switch (issue) {
    case "expired":
      return { key: "flow.expired", action: again, lockMs: 0 };
    case "alreadyLinked":
      return { key: "flow.alreadyLinked", action: "flow.retry", lockMs: 0 };
    case "noDeviceSlot":
      return { key: "flow.noDeviceSlot", action: "flow.retry", lockMs: 0 };
    case "unavailable":
      return { key: "flow.unavailable", action: "flow.retry", lockMs: 30_000 };
    case "codeUnavailable":
      return { key: "flow.codeUnavailable", action: "flow.useQr", lockMs: 0 };
    case "cooldown":
      return { key: "flow.cooldown", action: "flow.getAnother", lockMs: 60_000 };
    case "numbers":
      return { key: "flow.numbersLimit", action: "flow.useQr", lockMs: 0 };
    case "org":
      return { key: "flow.orgLimit", action: "flow.getAnother", lockMs: 60_000 };
    case "tooMany":
      return { key: "flow.tooMany", action: "flow.getAnother", lockMs: 60_000 };
    case "busy":
      return { key: "flow.busy", action: "flow.retry", lockMs: 5_000 };
    case "off":
      return { key: "card.off", action: null, lockMs: 0 };
    default:
      return { key: "flow.failed", action: "flow.retry", lockMs: 0 };
  }
}

/** A failure: its sentence as an alert and its one button, focused so the next step is one press away. */
export function IssueBlock({
  language,
  issue,
  method,
  locked,
  onAction,
}: {
  language: ConnectLanguage;
  issue: FlowIssue;
  method: FlowMethod;
  locked: boolean;
  onAction: (action: IssueAction) => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const view = issueView(issue, method);
  const Icon = issue === "expired" ? Hourglass : TriangleAlert;
  const ActionIcon = view.action === "flow.useQr" ? QrCode : RefreshCw;
  return (
    <div role="alert" className="grid min-w-0 gap-3 rounded-lg bg-muted/60 p-3 text-sm leading-5">
      <p className="flex min-w-0 items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0">{c[view.key]}</span>
      </p>
      {view.action ? (
        <Button
          variant="outline"
          autoFocus
          disabled={locked}
          className="min-h-11 w-full sm:w-fit"
          onClick={() => view.action && onAction(view.action)}
        >
          <ActionIcon aria-hidden />
          {c[view.action]}
        </Button>
      ) : null}
    </div>
  );
}

/** The QR tab's words around the code (UI-SPEC § 2.2). `code` is `PairQr`'s canvas, or null. */
export function QrPanelView({
  language,
  phase,
  phoneHint,
  code,
  ready,
  onSwitch,
  onNew,
}: {
  language: ConnectLanguage;
  phase: FlowPhase;
  phoneHint: boolean;
  code: ReactNode;
  ready: boolean;
  onSwitch: () => void;
  onNew: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  return (
    <div className="grid min-w-0 gap-4">
      <ol className="list-decimal space-y-1 pl-5 text-sm leading-5">
        <li>{c["flow.qrStep1"]}</li>
        <li>{c["flow.qrStep2"]}</li>
        <li>{c["flow.qrStep3"]}</li>
      </ol>
      {phoneHint ? (
        <p className="text-muted-foreground text-sm leading-5">
          {c["flow.qrOnPhone"]}{" "}
          <Button variant="link" className="min-h-11 align-baseline" onClick={onSwitch}>
            {c["flow.tabCode"]}
          </Button>
        </p>
      ) : null}
      {phase === "hidden" ? (
        <div className="grid justify-items-center gap-3 py-6 text-center">
          <p role="status" className="text-muted-foreground text-sm leading-5">
            {c["flow.qrHidden"]}
          </p>
          <Button variant="outline" autoFocus className="min-h-11 w-full sm:w-fit" onClick={onNew}>
            <RefreshCw aria-hidden />
            {c["flow.qrNew"]}
          </Button>
        </div>
      ) : (
        <>
          <div className="mx-auto grid aspect-square w-full max-w-72 place-items-center overflow-hidden rounded-lg bg-muted/40 dark:bg-white dark:p-2">
            {code ? (
              <div className="w-full fade-in-0 animate-in duration-150 motion-reduce:animate-none">
                {code}
              </div>
            ) : (
              <Spinner className="text-muted-foreground" />
            )}
          </div>
          <p role="status" className="text-center text-muted-foreground text-sm leading-5">
            {ready ? c["flow.qrReady"] : c["flow.qrWaiting"]}
          </p>
        </>
      )}
    </div>
  );
}

/** Ends the flow: an open pair that did not link is cancelled (W4), then the caller closes. */
export function endFlow({
  pair,
  linked,
  onClose,
}: {
  pair: PersonalPair | null;
  linked: boolean;
  onClose: () => void;
}) {
  if (pair && !linked) void cancelPair(PERSONAL_BASE, pair).then(invalidatePersonalStatus);
  onClose();
}

/** Linked: the toast, then the caller's next step (the flow closes). */
export function completeLink(
  language: ConnectLanguage,
  onLinked: () => void,
  notify: (message: string) => void = (m) => void toast.success(m),
) {
  notify(PERSONAL_WA_COPY[language]["flow.linkedToast"]);
  onLinked();
}

/** True for `ms` after `since` changes (a retry that must wait), then false. */
function useLocked(ms: number, since: unknown) {
  const [locked, setLocked] = useState(ms > 0);
  useEffect(() => {
    setLocked(ms > 0 && since !== null);
    if (ms <= 0 || since === null) return;
    const t = setTimeout(() => setLocked(false), ms);
    return () => clearTimeout(t);
  }, [ms, since]);
  return locked;
}

/** The code tab's second step: polls the code for this session and shows it with its countdown. */
function CodeShown({
  language,
  pair,
  onOther,
  onFailed,
}: {
  language: ConnectLanguage;
  pair: FlowPair;
  onOther: () => void;
  onFailed: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const { frame, failed } = useCode(pair);
  const now = useNow();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (failed) onFailed();
  }, [failed, onFailed]);
  if (!frame)
    return (
      <p role="status" className="flex items-center gap-2 py-6 text-muted-foreground text-sm">
        <Spinner />
        {c["flow.getting"]}
      </p>
    );
  return (
    <PairCodeDisplay
      language={language}
      code={frame.code}
      expiresAt={frame.expiresAt}
      now={now}
      copied={copied}
      onCopy={() => void copyThenReset(frame.code, (t) => navigator.clipboard.writeText(t), setCopied)}
      onOther={onOther}
    />
  );
}

/**
 * The link flow. Mounted means open; `onClose` runs when the member leaves without linking (the pair is cancelled
 * first), `onLinked` once the phone accepted (after the toast) in place of `onClose`.
 */
export function LinkFlow({
  language,
  onLinked,
  onClose,
}: {
  language: ConnectLanguage;
  onLinked: () => void;
  onClose: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const desktop = useIsDesktop();
  const coarse = useMediaQuery("(pointer: coarse)");
  const layout = linkLayout({ desktop, coarse });
  const [state, dispatch] = useReducer(flowReducer, layout.method, initialFlow);
  const status = usePersonalStatus(state.pair ? 1500 : 0);
  const pairQr = usePair();
  const [opener] = useState(() => ({
    current: typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null),
  }));
  const active = useRef<FlowPair | null>(null);
  const linked = useRef(false);
  const seen = useRef(false);
  // Bumped on every tab switch, reset and close: a QR request still in flight then belongs to nobody.
  const generation = useRef(0);
  active.current = state.pair;

  const drop = useCallback((pair: FlowPair | null) => {
    if (pair) void cancelPair(PERSONAL_BASE, pair).then(invalidatePersonalStatus);
  }, []);
  // Unmounted without linking (the caller closed it): cancel the open pair.
  useEffect(
    () => () => {
      if (!linked.current) drop(active.current);
    },
    [drop],
  );

  const runPair = pairQr.run;
  const startQr = useCallback(async () => {
    dispatch({ type: "start" });
    seen.current = false;
    const mine = generation.current;
    const revision = (await readPersonalStatus().catch(() => null))?.link?.revision;
    if (mine !== generation.current) return;
    if (revision === undefined) return dispatch({ type: "issue", issue: "failed" });
    const out = await runPair({ expectedRevision: revision });
    if (mine !== generation.current) {
      if (out?.ok) void cancelPair(PERSONAL_BASE, { ...out.data, revision }).then(invalidatePersonalStatus);
      return;
    }
    if (!out) return dispatch({ type: "hide" });
    if (!out.ok) return dispatch({ type: "issue", issue: pairIssue(out.error) });
    const { challengeId, epoch, expiresAt } = out.data;
    dispatch({ type: "started", pair: { challengeId, epoch, expiresAt, revision, method: "qr" } });
  }, [runPair]);
  useEffect(() => {
    if (state.method === "qr" && state.phase === "idle") void startQr();
  }, [state.method, state.phase, startQr]);

  // The server's view of the open pair: linked closes the flow; a newer revision or a drop after pairing ends it.
  const data = status.data;
  useEffect(() => {
    const pair = state.pair;
    if (!pair || state.phase !== "waiting" || !data) return;
    const step = personalPairStatus(data.link, pair.revision);
    if (step === "linked") {
      linked.current = true;
      dispatch({ type: "linked" });
      completeLink(language, onLinked);
    } else if (step === "pairing") seen.current = true;
    else if (step === "stale" || (step === "lost" && seen.current)) {
      drop(pair);
      dispatch({ type: "issue", issue: attentionIssue(data.link?.attention ?? null) });
    }
  }, [data, state.pair, state.phase, language, onLinked, drop]);

  // A pairing code stops working at its deadline: it is cancelled and the flow offers another one.
  useEffect(() => {
    const pair = state.pair;
    if (pair?.method !== "code" || state.phase !== "waiting") return;
    const t = setTimeout(
      () => {
        drop(pair);
        dispatch({ type: "expired" });
      },
      Math.max(0, Date.parse(pair.expiresAt) - Date.now()),
    );
    return () => clearTimeout(t);
  }, [state.pair, state.phase, drop]);

  const view = state.issue ? issueView(state.issue, state.method) : null;
  const locked = useLocked(view?.lockMs ?? 0, state.issue);
  const close = () => {
    const pair = active.current;
    active.current = null;
    generation.current++;
    endFlow({ pair, linked: linked.current, onClose });
  };
  const switchTab = (method: FlowMethod) => {
    if (method === state.method) return;
    generation.current++;
    drop(state.pair);
    dispatch({ type: "tab", method });
  };
  const onIssueAction = (action: IssueAction) => {
    if (action === "flow.useQr") switchTab("qr");
    else {
      generation.current++;
      dispatch({ type: "reset" });
    }
  };
  const onQrEnd = useCallback((expired: boolean, failed: boolean) => {
    if (!failed) return void (expired && dispatch({ type: "left", now: Date.now() }));
    const mine = generation.current;
    void qrFailure().then((issue) => {
      if (mine === generation.current) dispatch({ type: "issue", issue });
    });
  }, []);
  const onCodeFailed = useCallback(() => {
    drop(active.current);
    dispatch({ type: "issue", issue: "failed" });
  }, [drop]);

  const issue =
    state.phase === "issue" && state.issue ? (
      <IssueBlock
        language={language}
        issue={state.issue}
        method={state.method}
        locked={locked}
        onAction={onIssueAction}
      />
    ) : null;
  const qrPair = state.pair?.method === "qr" ? state.pair : null;
  const qrStatus: PairStatus = state.phase === "linked" ? "linked" : "waiting";
  const qrContent =
    issue ??
    (qrPair ? (
      <PairQr
        basePath={PERSONAL_BASE}
        pair={qrPair}
        status={qrStatus}
        onEnd={onQrEnd}
        onCancelled={invalidatePersonalStatus}
      >
        {({ frame, code }) => (
          <QrPanelView
            language={language}
            phase={state.phase}
            phoneHint={layout.phoneHint}
            code={code}
            ready={!!frame}
            onSwitch={() => switchTab("code")}
            onNew={() => dispatch({ type: "reset" })}
          />
        )}
      </PairQr>
    ) : (
      <QrPanelView
        language={language}
        phase={state.phase}
        phoneHint={layout.phoneHint}
        code={null}
        ready={false}
        onSwitch={() => switchTab("code")}
        onNew={() => dispatch({ type: "reset" })}
      />
    ));
  const codePair = state.pair?.method === "code" ? state.pair : null;
  const codeContent =
    issue ??
    (codePair ? (
      <CodeShown
        language={language}
        pair={codePair}
        onFailed={onCodeFailed}
        onOther={() => {
          drop(codePair);
          dispatch({ type: "reset" });
        }}
      />
    ) : (
      <PairCode
        language={language}
        onStarted={(pair) => dispatch({ type: "started", pair })}
        onIssue={(i) => dispatch({ type: "issue", issue: i })}
      />
    ));

  const body = (
    <div data-testid="whatsapp-link-flow" data-method={state.method} className="grid min-w-0 gap-4">
      <Tabs value={state.method} onValueChange={(v) => switchTab(v === "qr" ? "qr" : "code")}>
        <TabsList className="h-auto w-full max-md:h-auto">
          <TabsTrigger value="qr" className="h-auto min-h-11 flex-1 max-md:h-auto">
            <QrCode className="size-4" aria-hidden />
            {c["flow.tabQr"]}
          </TabsTrigger>
          <TabsTrigger value="code" className="h-auto min-h-11 flex-1 max-md:h-auto">
            <Smartphone className="size-4" aria-hidden />
            {c["flow.tabCode"]}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="qr" className="pt-4">
          {state.method === "qr" ? qrContent : null}
        </TabsContent>
        <TabsContent value="code" className="pt-4">
          {state.method === "code" ? codeContent : null}
        </TabsContent>
      </Tabs>
      <Button variant="ghost" className="min-h-11 w-full sm:w-fit sm:justify-self-end" onClick={close}>
        {c["flow.cancel"]}
      </Button>
    </div>
  );
  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };
  if (layout.container === "sheet")
    return (
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          finalFocus={opener}
          className="gap-4 overflow-y-auto px-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          <SheetTitle className="pr-12">{c["flow.title"]}</SheetTitle>
          {body}
        </SheetContent>
      </Sheet>
    );
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" finalFocus={opener}>
        <DialogTitle className="pr-10">{c["flow.title"]}</DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  );
}
