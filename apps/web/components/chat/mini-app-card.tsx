"use client";

import { useQueryClient } from "@tanstack/react-query";
import { FileText, PanelsTopLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { type MiniAppCardKind, readMiniAppDestination } from "@/lib/card-queries";
import { queryKeys, useMe } from "@/lib/queries";

type Step = "idle" | "checking" | "form" | "changed" | "unavailable";
type Props = { kind: MiniAppCardKind; messageId: string; version: number; platformOwned: boolean };

export function MiniAppCardRow({
  kind,
  state,
  onOpen,
  version,
}: {
  kind: MiniAppCardKind;
  state: Step;
  onOpen: () => void;
  version?: number;
}) {
  const draft = kind === "mini_app_draft";
  const title = draft ? "App draft" : "Mini app";
  const Icon = draft ? FileText : PanelsTopLeft;
  const label =
    state === "changed"
      ? "Review version"
      : state === "form"
        ? "Open form"
        : draft
          ? "Review draft"
          : "Open app";
  const status =
    state === "unavailable"
      ? "This app is unavailable."
      : state === "checking"
        ? "Checking access…"
        : state === "changed"
          ? "A new version is available."
          : state === "form"
            ? "Form ready."
            : draft
              ? "Private review"
              : "Access required";
  return (
    <article
      data-testid="agent-card"
      data-kind={kind}
      data-version={version}
      aria-label={title}
      className="mt-1 flex w-full max-w-[34rem] flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-card-foreground shadow-xs"
    >
      <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="grid min-w-0 flex-1 gap-1">
        <h3 className="font-medium text-sm">{title}</h3>
        <p role="status" className="wrap-anywhere text-muted-foreground text-xs">
          {status}
        </p>
      </div>
      <Button
        variant="outline"
        className="min-h-11"
        aria-disabled={state === "checking"}
        onClick={() => {
          if (state !== "checking") onOpen();
        }}
      >
        {label}
      </Button>
    </article>
  );
}

// Navigation goes to the normal signed-in review or details page. Its own
// fresh access check and explicit Open app gesture precede any viewer frame.
function Follow({ href }: { href: string }) {
  const router = useRouter();
  const sent = useRef(false);
  useEffect(() => {
    if (!sent.current) {
      sent.current = true;
      router.push(href);
    }
  }, [href, router]);
  return null;
}

function AppReference({
  kind,
  messageId,
  version,
  platformOwned,
  session,
}: { session: string | undefined } & Props) {
  const [state, setState] = useState<Step>(platformOwned ? "idle" : "unavailable");
  const [destination, setDestination] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  const qc = useQueryClient();
  useEffect(() => () => pending.current?.abort(), []);
  async function choose() {
    if (!session || !platformOwned || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const current = () =>
      !controller.signal.aborted &&
      qc.getQueryData<{ sessionId: string }>(queryKeys.me)?.sessionId === session;
    setState("checking");
    try {
      const to = await readMiniAppDestination(kind, messageId, controller.signal);
      if (!current()) return;
      if (!to) setState("unavailable");
      else if (to.label === "Review version" && state !== "changed") setState("changed");
      else if (to.label === "Open form" && state !== "form") setState("form");
      else setDestination(to.href);
    } catch {
      if (current()) setState("unavailable");
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }
  return (
    <>
      <MiniAppCardRow state={state} kind={kind} version={version} onOpen={() => void choose()} />
      {destination && <Follow href={destination} />}
    </>
  );
}

export function MiniAppCard(props: Props) {
  const viewer = useMe({ enabled: false }).data;
  const session = viewer?.sessionId;
  return (
    <AppReference
      key={[props.messageId, props.kind, props.version, session, props.platformOwned].join("/")}
      {...props}
      session={session}
    />
  );
}
