"use client";

import type { AppOpened } from "@ocw/contracts";
import { ExternalLink, FileDown, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { type AppBridge, type AppLook, createAppBridge, type ServiceCall } from "@/lib/app-bridge";
import { reportAppProblem, useAppLive } from "@/lib/app-queries";
import { downloadFrom, saveBlob } from "@/lib/skills-queries";
import { installedTransfer } from "@/lib/workspace-transfer";
import { AllowServiceDialog, ConfirmCallDialog } from "./app-services";

/** An app that has not started by then says so and offers another try. */
const START_WITHIN_MS = 15_000;

type Wish =
  | { kind: "open"; url: string }
  | { kind: "file"; file: { name: string; text: string; type: string } }
  | { kind: "original"; file: { name: string; path: string } }
  | { kind: "allow"; service: string }
  | { kind: "confirm"; call: ServiceCall };
type Asked = Wish & { done: (yes?: boolean) => void };
const isCall = (wish: Wish) => wish.kind === "allow" || wish.kind === "confirm";

function look(theme: AppLook["theme"]): AppLook {
  const style = getComputedStyle(document.documentElement);
  return {
    theme,
    accent: style.getPropertyValue("--primary").trim(),
    onAccent: style.getPropertyValue("--primary-foreground").trim(),
  };
}

/** The installed app hands an address to the system browser from its own page; the web opens a tab. */
function openOutside(url: string) {
  if (installedTransfer()) window.location.assign(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}
async function keepFile({ name, text, type }: { name: string; text: string; type: string }) {
  if (!installedTransfer()) return saveBlob(new Blob([text], { type }), name);
  await navigator.clipboard.writeText(text);
  toast.success("Copied. Paste it into a file or a spreadsheet.");
}

/**
 * ADR-0173: the sealed frame one app runs in. The page comes from the API with its own policy; it keeps an origin of
 * its own, reaches no network, and speaks only through the port given to its first load. Mount one per opening
 * (`key={opened.url}`): the address works once.
 */
export function AppFrame({
  appId,
  title,
  opened,
  shared,
  onProblem,
  onReload,
}: {
  appId: string;
  title: string;
  opened: AppOpened;
  /** Somebody else has the app too. */
  shared: boolean;
  onProblem: (problem: { message: string; line?: number }) => void;
  onReload: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<AppBridge | null>(null);
  const [state, setState] = useState<"starting" | "ready" | "failed">("starting");
  const [asked, setAsked] = useState<Asked | null>(null);
  const queue = useRef<Asked[]>([]);
  // One question about a service at a time, and a no stands until the app is opened again.
  const allowing = useRef(new Map<string, Promise<boolean>>());
  const router = useRouter();
  const theme = useTheme().resolvedTheme === "dark" ? "dark" : "light";

  useEffect(() => {
    if (state !== "starting") return;
    const timer = setTimeout(() => setState("failed"), START_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [state]);
  useEffect(() => () => bridge.current?.close(), []);
  // A frame later: the new colours are on the page by then.
  useEffect(() => {
    const frame = requestAnimationFrame(() => bridge.current?.theme(look(theme)));
    return () => cancelAnimationFrame(frame);
  }, [theme]);
  useAppLive(appId, (collections) => bridge.current?.changed(collections));
  // What somebody else changed while this window was in the background.
  useEffect(() => {
    const refresh = () => bridge.current?.changed(["*"]);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  // Only what waits for a service queues: an app cannot pile up links and files to open.
  const ask = (wish: Wish) =>
    new Promise<boolean>((resolve) => {
      const waiting = queue.current;
      if (waiting.length && !isCall(wish)) return resolve(false);
      const one: Asked = {
        ...wish,
        done: (yes = false) => {
          const at = waiting.indexOf(one);
          if (at < 0) return;
          waiting.splice(at, 1);
          resolve(yes);
          // A no to one call is a no to the ones behind it.
          if (!yes && one.kind === "confirm")
            for (const next of waiting.filter((w) => w.kind === "confirm")) next.done();
          setAsked(waiting[0] ?? null);
        },
      };
      waiting.push(one);
      setAsked(waiting[0] ?? null);
    });
  const allowService = (service: string) => {
    const known = allowing.current.get(service);
    if (known) return known;
    const answer = ask({ kind: "allow", service });
    allowing.current.set(service, answer);
    // Allowed and asked again later: it was stopped, or the app wants more.
    void answer.then((yes) => yes && allowing.current.delete(service));
    return answer;
  };

  const loaded = () => {
    // Only the first page gets a port. A frame that went elsewhere is not the app any more.
    if (bridge.current) {
      bridge.current.close();
      return setState("failed");
    }
    const channel = new MessageChannel();
    bridge.current = createAppBridge(channel.port1, {
      appId,
      versionId: opened.versionId,
      request: (method, path, body) =>
        method === "GET"
          ? api.get<unknown>(path)
          : method === "PATCH"
            ? api.patch<unknown>(path, { body })
            : api.post<unknown>(path, { body }),
      upload: (path, body) => api.postRaw<unknown>(path, { body, contentType: "application/octet-stream" }),
      open: async (url) => void (await ask({ kind: "open", url })),
      openWork: (id) => router.push(`/work-zone/${id}`),
      download: async (file) => void (await ask({ kind: "file", file })),
      save: async (file) => void (await ask({ kind: "original", file })),
      allowService,
      confirmCall: (call) => ask({ kind: "confirm", call }),
      ready: () => setState("ready"),
      problem: (problem) => {
        onProblem(problem);
        void reportAppProblem(appId, { versionId: opened.versionId, ...problem });
      },
    });
    frame.current?.contentWindow?.postMessage(
      {
        ocw: "start",
        me: opened.me,
        role: opened.role,
        collections: opened.collections,
        ...look(theme),
        lang: navigator.language,
      },
      "*",
      [channel.port2],
    );
  };

  if (state === "failed")
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <p role="alert" className="text-sm">
          The app did not open.
        </p>
        <Button variant="outline" className="min-h-11" onClick={onReload}>
          <RotateCcw /> Try again
        </Button>
      </div>
    );
  return (
    <div className="relative min-h-0 flex-1">
      <iframe
        ref={frame}
        title={title}
        src={opened.url}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        data-testid="app-frame"
        // A frame keeps every tap on it to itself, so an open menu over it would neither get its tap nor close.
        className="absolute inset-0 block size-full border-0 bg-background in-[body:has([role=menu])]:pointer-events-none"
        onLoad={loaded}
      />
      {state === "starting" ? <AppStarting /> : null}
      {asked?.kind === "allow" ? (
        <AllowServiceDialog
          key={asked.service}
          appId={appId}
          title={title}
          service={asked.service}
          shared={shared}
          done={asked.done}
        />
      ) : asked?.kind === "confirm" ? (
        <ConfirmCallDialog key={asked.call.hash} title={title} call={asked.call} done={asked.done} />
      ) : asked ? (
        <AskedDialog asked={asked} />
      ) : null}
    </div>
  );
}

export function AppStarting() {
  return (
    <div
      role="status"
      aria-label="Opening the app"
      className="absolute inset-0 grid content-start gap-4 bg-background p-4 sm:p-6"
    >
      <Skeleton className="h-7 w-40" />
      <Skeleton className="h-10 w-full max-w-md" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

function AskedDialog({ asked }: { asked: Exclude<Asked, { kind: "allow" | "confirm" }> }) {
  const link = asked.kind === "open";
  const act = () => {
    if (asked.kind === "open") openOutside(asked.url);
    else
      void (
        asked.kind === "file"
          ? keepFile(asked.file)
          : downloadFrom(asked.file.path, { method: "GET" }, asked.file.name)
      ).catch(() => toast.error("The file could not be saved."));
    asked.done();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && asked.done()}>
      <DialogContent data-testid="app-asks">
        <DialogHeader>
          <DialogTitle className="break-words">
            {link ? `Open ${new URL(asked.url).host}?` : `Save “${asked.file.name}”?`}
          </DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {asked.kind === "open"
              ? asked.url
              : asked.kind === "file"
                ? "The app made this file."
                : "Somebody added this file to the app."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={() => asked.done()}>
            Cancel
          </Button>
          <Button className="min-h-11" onClick={act}>
            {link ? <ExternalLink /> : <FileDown />}
            {link ? "Open" : asked.kind === "file" && installedTransfer() ? "Copy its contents" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
