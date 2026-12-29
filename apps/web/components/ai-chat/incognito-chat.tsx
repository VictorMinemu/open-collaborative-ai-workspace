"use client";

import { type PrivateEntry, type PrivateLease, type PrivateOffer, PrivateTurn } from "@ocw/contracts";
import { ArrowLeft, LockKeyhole, SendHorizontal, Square } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { privateControl, privateOffer, privateTurn } from "@/lib/incognito-stream";
import { useMe } from "@/lib/queries";
import { monitorLease } from "./incognito-lifecycle";

const endedText = "This incognito chat has ended. Its messages are gone.";
const coreExplanation =
  "This chat ends 30 minutes after you start. This tab holds the conversation while it is open. Leaving or hiding it clears the text. Tandem keeps a record that the session existed and records usage. It does not keep the messages or add them to memory.";
const button = "min-h-11 min-w-11";
type Offer = Extract<PrivateOffer, { available: true }>;
type Live = { offer: Offer; lease: PrivateLease; issued: number };

export function privateClock(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");
}
function Processing({ offer }: { offer: Offer }) {
  return (
    <div className="min-w-0 break-words text-sm">
      <p className="font-medium">{offer.processor}</p>
      <p className="text-muted-foreground">
        {offer.model} ·{" "}
        {offer.location === "self_hosted"
          ? "Self-hosted"
          : offer.location === "remote"
            ? "Remote processing"
            : "Local test"}
      </p>
      <p className="mt-1 text-muted-foreground">{offer.retention}</p>
    </div>
  );
}
export function IncognitoDisclosure({
  offer,
  start,
  busy,
}: {
  offer: PrivateOffer;
  start: () => void;
  busy: boolean;
}) {
  return (
    <section className="mx-auto grid w-full max-w-xl gap-5 p-4 sm:p-8" aria-label="Private processing">
      <p className="text-sm leading-6">{coreExplanation}</p>
      {offer.available ? (
        <Processing offer={offer} />
      ) : (
        <div role="status">
          <p className="font-medium">Incognito chat is unavailable in this workspace.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Ask a workspace operator to configure a reviewed model and confirm that the provider and any proxy
            keep no chat content.
          </p>
        </div>
      )}
      <Button type="button" className={button} disabled={!offer.available || busy} onClick={start}>
        {busy ? "Starting…" : "Start"}
      </Button>
    </section>
  );
}
function notifyEnd(id: string) {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel("ocw.incognito.closed");
    channel.postMessage(id);
    channel.close();
  } catch {
    /* The mandatory status check does not rely on a broadcast. */
  }
}
function closeRemote(id: string) {
  notifyEnd(id);
  void privateControl("end", { leaseId: id }).catch(() => {});
}
export function IncognitoChat() {
  const me = useMe({ enabled: false });
  if (!me.data || me.isError)
    return (
      <p role="status" className="p-4">
        Sign in to start an incognito chat.
      </p>
    );
  return <IncognitoSession key={`${me.data.organization.id}/${me.data.user.id}/${me.data.sessionId}`} />;
}
function IncognitoSession() {
  const [offer, setOffer] = useState<PrivateOffer | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [ended, setEnded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const version = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const control = new AbortController();
    const current = ++version.current;
    void privateOffer(control.signal).then(
      (o) => {
        if (version.current === current) setOffer(o);
      },
      () => {
        if (version.current === current) setOffer({ available: false });
      },
    );
    return () => {
      ++version.current;
      control.abort();
    };
  }, []);
  const end = useCallback((failed: boolean) => {
    ++version.current;
    setLive(null);
    setEnded(true);
    setFailure(failed);
    setBusy(false);
    heading.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!busy) return;
    const leave = () => end(true);
    const visibility = () => {
      if (document.hidden) leave();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
    };
  }, [busy, end]);
  async function start() {
    if (!offer?.available || busy || document.hidden) return;
    const current = ++version.current;
    setBusy(true);
    setFailure(false);
    const issued = performance.now();
    try {
      const lease = await privateControl("open", { reviewId: offer.reviewId });
      if (current !== version.current || document.hidden || lease.state !== "open") {
        closeRemote(lease.leaseId);
        if (current === version.current) end(true);
        return;
      }
      setLive({ lease, offer, issued });
      setEnded(false);
    } catch {
      if (current === version.current) {
        setOffer({ available: false });
        setFailure(true);
      }
    } finally {
      if (current === version.current) setBusy(false);
    }
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="incognito-page">
      <header className="flex min-h-14 flex-wrap items-center justify-between gap-1 border-b px-3 py-1">
        <h1 ref={heading} tabIndex={-1} className="flex items-center gap-2 font-semibold outline-none">
          <LockKeyhole className="size-4" aria-hidden />
          Incognito
        </h1>
        <Link href="/chat/ai" className={buttonVariants({ variant: "ghost", className: button })}>
          <ArrowLeft aria-hidden />
          Back to Chats
        </Link>
      </header>
      {live ? (
        <PrivateReader session={live} end={end} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {ended && (
            <p role="status" className="mx-auto max-w-xl px-4 pt-6 font-medium sm:px-8">
              {endedText}
            </p>
          )}
          {failure && (
            <p role="alert" className="mx-auto max-w-xl px-4 pt-3 text-sm sm:px-8">
              {ended
                ? "The private connection was interrupted. This chat cannot be recovered."
                : "The private session could not start. Return to Chats and check availability again."}
            </p>
          )}
          {offer ? (
            <IncognitoDisclosure offer={offer} busy={busy} start={start} />
          ) : (
            <p role="status" className="p-4">
              Checking private processing…
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Only ephemeral buffers and plain DOM text nodes contain the dialogue. They can be
 * removed synchronously on suspension without waiting for a render or a network reply. */
function PrivateReader({ session, end }: { session: Live; end: (failed: boolean) => void }) {
  const { lease, issued, offer } = session;
  const { leaseId } = lease;
  const state = useRef({
    active: true,
    dialogue: [] as PrivateEntry[],
    stream: null as AbortController | null,
    generation: null as string | null,
  });
  const field = useRef<HTMLTextAreaElement>(null),
    list = useRef<HTMLDivElement>(null),
    surface = useRef<HTMLDivElement>(null);
  const [time, setTime] = useState(0);
  const [phase, setPhase] = useState<"ready" | "waiting" | "answering" | "stopping">("ready");
  const [status, setStatus] = useState("");
  const erase = useCallback(
    (failed: boolean, leaving = false) => {
      const current = state.current;
      if (!current.active) return;
      current.active = false;
      current.stream?.abort();
      current.stream = null;
      current.generation = null;
      current.dialogue.length = 0;
      if (field.current) field.current.value = "";
      list.current?.replaceChildren();
      if (surface.current) surface.current.hidden = true;
      if (leaving) {
        // A strict-mode effect rehearsal immediately reattaches this empty reader.
        queueMicrotask(() => {
          if (!current.active) closeRemote(leaseId);
        });
      } else {
        closeRemote(leaseId);
        end(failed);
      }
    },
    [end, leaseId],
  );
  useLayoutEffect(() => {
    const current = state.current;
    current.active = true;
    if (surface.current) surface.current.hidden = false;
    const status = (signal: AbortSignal) => privateControl("status", { leaseId }, signal);
    const cancel = monitorLease(
      lease,
      issued,
      status,
      () => erase(true),
      (ms) => setTime(Math.ceil(ms / 1000)),
    );
    const leave = () => erase(false),
      lost = () => erase(true);
    const visibility = () => {
      if (document.hidden) leave();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) leave();
    };
    let revision = 0;
    const refresh = () => {
      const frame = surface.current;
      if (!current.active || !frame) return;
      frame.hidden = true;
      const request = ++revision;
      void privateControl("status", { leaseId }).then((l) => {
        if (!current.active || request !== revision) return;
        if (document.hidden || l.leaseId !== leaseId || l.expiresAt !== lease.expiresAt || l.state !== "open")
          return lost();
        frame.hidden = false;
      }, lost);
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    window.addEventListener("offline", lost);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("freeze", leave);
    let bus: BroadcastChannel | undefined;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        bus = new BroadcastChannel("ocw.incognito.closed");
        bus.onmessage = ({ data }) => {
          if (data === leaseId) leave();
        };
      }
    } catch {
      /* Status remains authoritative. */
    }
    if (document.hidden) leave();
    else field.current?.focus();
    return () => {
      cancel();
      bus?.close();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("offline", lost);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("freeze", leave);
      erase(false, true);
    };
  }, [erase, lease, leaseId, issued]);
  async function stop() {
    const s = state.current;
    if (!s.active || !s.generation || phase !== "answering") return;
    const generationId = s.generation;
    setPhase("stopping");
    try {
      const l = await privateControl("stop", { leaseId, generationId });
      if (l.state !== "open" || l.leaseId !== leaseId || l.generationId === generationId) erase(true);
    } catch {
      erase(true);
    }
  }
  async function send() {
    const s = state.current,
      input = field.current,
      stage = list.current;
    if (!s.active || !input || !stage || s.stream || !input.value.trim()) return;
    const request = PrivateTurn.safeParse({
      leaseId,
      requestId: crypto.randomUUID(),
      dialogue: [...s.dialogue, { role: "user", text: input.value }],
    });
    if (!request.success) {
      setStatus("This chat has reached a text limit. Shorten your message or start a new chat.");
      input.focus();
      return;
    }
    const row = document.createElement("section");
    row.className = "grid gap-4 pb-5";
    const prompt = document.createElement("p"),
      answer = document.createElement("p");
    prompt.className = "max-w-[90%] justify-self-end rounded-xl bg-muted px-3 py-2";
    prompt.textContent = input.value;
    prompt.setAttribute("aria-label", "You");
    answer.setAttribute("aria-label", "Assistant");
    row.append(prompt, answer);
    stage.append(row);
    input.value = "";
    stage.scrollTop = stage.scrollHeight;
    setPhase("waiting");
    setStatus("Answering…");
    const stream = new AbortController();
    s.stream = stream;
    let done = false;
    try {
      await privateTurn(request.data, stream.signal, (event) => {
        if (!s.active || s.stream !== stream) return;
        if (event.type === "started") {
          s.generation = event.generationId;
          setPhase("answering");
        } else if (event.type === "delta") {
          const anchored = stage.scrollHeight - stage.scrollTop - stage.clientHeight < 60;
          answer.append(document.createTextNode(event.text));
          if (anchored) stage.scrollTop = stage.scrollHeight;
        } else if (event.type === "done") done = true;
        else if (event.type === "stopped") {
          answer.replaceChildren();
          setStatus("Answer stopped.");
        } else erase(true);
      });
      if (done && s.active) {
        s.dialogue = [...request.data.dialogue, { role: "assistant", text: answer.textContent ?? "" }];
        setStatus("Answer complete.");
      }
    } catch {
      erase(true);
    } finally {
      if (s.active && s.stream === stream) {
        s.stream = null;
        s.generation = null;
        setPhase("ready");
        requestAnimationFrame(() => field.current?.focus());
      }
    }
  }
  const warning =
    time > 0 && time <= 60
      ? "One minute remaining"
      : time > 60 && time <= 300
        ? "Five minutes remaining"
        : "";
  return (
    <div ref={surface} className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col px-3 py-2 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="timer" aria-label="Time remaining" className="font-medium tabular-nums">
          {privateClock(time * 1000)}
        </span>
        <span role="status" className="sr-only">
          {warning}
        </span>
        <Button type="button" variant="outline" className={button} onClick={() => erase(false)}>
          End chat
        </Button>
      </div>
      <div className="max-h-[23dvh] overflow-auto py-2">
        <Processing offer={offer} />
      </div>
      <div
        ref={list}
        data-testid="private-dialogue"
        aria-label="Private conversation"
        role="log"
        aria-live="off"
        className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap py-4 text-sm leading-6 [overflow-wrap:anywhere]"
      />
      <p role="status" className="mb-1 min-h-5 text-xs text-muted-foreground">
        {status}
      </p>
      <div className="flex items-end gap-2 pb-[env(safe-area-inset-bottom)]">
        <Textarea
          ref={field}
          className="max-h-40 min-h-12 min-w-0 flex-1 resize-none"
          aria-label="Private message"
          placeholder="Private message"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          disabled={phase !== "ready"}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {phase === "ready" ? (
          <Button type="button" aria-label="Send" className={button} onClick={send}>
            <SendHorizontal aria-hidden />
          </Button>
        ) : (
          <Button
            type="button"
            aria-label="Stop"
            variant="outline"
            className={button}
            onClick={stop}
            disabled={phase !== "answering"}
          >
            <Square aria-hidden />
            Stop
          </Button>
        )}
      </div>
    </div>
  );
}
