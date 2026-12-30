"use client";

import { type AppOpened, canEditApp } from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  Ellipsis,
  History,
  MoonStar,
  Pencil,
  Plug,
  Sparkles,
  Trash2,
  UserRoundPlus,
  Wrench,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/shell/page-header";
import { SkillConfirmDialog } from "@/components/skills/archive-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { errorMessage, isApiError } from "@/lib/api";
import { openApp, useApp, useAskAgent, useDeleteApp, useUndeleteApp } from "@/lib/app-queries";
import { cn } from "@/lib/utils";
import { AppVersionsSheet, RenameAppDialog } from "./app-dialogs";
import { AppFrame, AppStarting } from "./app-frame";
import { ReviewAppDialog, reviewHref, useAppReview } from "./app-review-dialog";
import { AppServicesDialog } from "./app-services";
import { ShareAppDialog } from "./app-share-dialog";

export const reachLabel = (reach: string, owner: string | null | undefined, mine: boolean) =>
  reach === "company"
    ? "Everyone in the company"
    : mine
      ? reach === "private"
        ? "Only you"
        : "Shared"
      : `Shared by ${owner ?? "a colleague"}`;

/** An app's page. `older` is shown when the id belongs to an app from before ADR-0173. */
export function AppPage({ appId, older }: { appId: string; older: ReactNode }) {
  const app = useApp(appId);
  // The name stays for a moment after the app went: what was on screen says so instead of turning into something else.
  const [had, setHad] = useState<string | null>(null);
  if (app.data && had !== app.data.app.name) setHad(app.data.app.name);
  if (isApiError(app.error, 404)) return had === null ? older : <AppGone name={had} />;
  // A failed refresh never takes an open app, and what somebody is writing in it, off the screen.
  if (app.data) return <OpenApp key={appId} detail={app.data} />;
  if (app.isError)
    return (
      <AppShell title="Mini app">
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <p role="alert" className="text-sm">
            {errorMessage(app.error)}
          </p>
          <Button variant="outline" className="min-h-11" onClick={() => void app.refetch()}>
            Try again
          </Button>
        </div>
      </AppShell>
    );
  return <AppShell title="Mini app" />;
}

function AppGone({ name }: { name: string }) {
  return (
    <AppShell title={name}>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <p role="status" className="text-sm">
          You do not have this app any more.
        </p>
        <Link href="/mini-apps" prefetch={false} className={cn(buttonVariants(), "min-h-11")}>
          See your mini apps
        </Link>
      </div>
    </AppShell>
  );
}

function AppShell({
  title,
  icon,
  description,
  actions,
  children,
}: {
  title: string;
  icon?: string;
  description?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        className="flex-nowrap"
        icon={
          <span className="flex items-center gap-1.5">
            <Link
              href="/mini-apps"
              prefetch={false}
              aria-label="All mini apps"
              className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "-ml-2 max-md:size-11")}
            >
              <ChevronLeft />
            </Link>
            {icon ? (
              <span aria-hidden className="text-xl leading-none">
                {icon}
              </span>
            ) : null}
          </span>
        }
        title={title}
        description={description}
        actions={actions}
      />
      {children ?? (
        <div className="relative min-h-0 flex-1">
          <AppStarting />
        </div>
      )}
    </div>
  );
}

function OpenApp({ detail }: { detail: NonNullable<ReturnType<typeof useApp>["data"]> }) {
  const { app, version, services } = detail;
  const mine = app.role === "owner";
  const editor = canEditApp(app.role);
  const agent = useAskAgent();
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [showing, setShowing] = useState<
    "share" | "versions" | "rename" | "review" | "services" | "delete" | null
  >(null);
  const router = useRouter();
  const review = useAppReview(app.id);
  // The version on screen stays until the person takes the new one: they may be writing in it. So the key is outside
  // `appKeys`, which every change refreshes.
  const opened = useQuery({
    queryKey: ["app-opening", app.id, attempt],
    queryFn: () => openApp(app.id),
    retry: false,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const reopen = () => {
    setProblem(null);
    setAttempt((n) => n + 1);
  };
  const newer = opened.data && opened.data.versionId !== version.id;
  const allowed = opened.data && opened.data.role !== app.role;

  return (
    <>
      <AppShell
        title={app.name}
        icon={app.icon}
        description={reachLabel(app.reach, app.owner?.name, mine)}
        actions={
          <>
            {mine ? (
              <Button variant="outline" size="sm" className="max-md:h-11" onClick={() => setShowing("share")}>
                <UserRoundPlus />
                <span className="max-sm:sr-only">Share</span>
              </Button>
            ) : null}
            {editor ? (
              <Button
                variant="outline"
                size="sm"
                className="max-md:h-11"
                onClick={() => agent.change(app.name)}
              >
                <Sparkles />
                <span className="max-sm:sr-only">Change it</span>
              </Button>
            ) : null}
            {editor || services.length ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="max-md:size-11"
                      aria-label="App options"
                    >
                      <Ellipsis />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end">
                  {services.length ? (
                    <DropdownMenuItem data-testid="app-services" onClick={() => setShowing("services")}>
                      <Plug /> Connected services…
                    </DropdownMenuItem>
                  ) : null}
                  {editor ? (
                    <>
                      <DropdownMenuItem onClick={() => setShowing("rename")}>
                        <Pencil /> Name and icon…
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setShowing("versions")}>
                        <History /> Versions…
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        data-testid="app-review"
                        onClick={() => (review ? router.push(reviewHref(review)) : setShowing("review"))}
                      >
                        <MoonStar /> {review ? "Nightly review…" : "Review it every night…"}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  {mine ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onClick={() => setShowing("delete")}>
                        <Trash2 /> Delete…
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        }
      >
        {newer || allowed ? (
          <Notice>
            <span className="min-w-0 flex-1">
              {newer ? "There is a newer version of this app." : "What you can do in this app has changed."}
            </span>
            <Button size="sm" variant="outline" className="max-md:h-11" onClick={reopen}>
              Update
            </Button>
          </Notice>
        ) : null}
        {problem && editor ? (
          <Notice>
            <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]">
              Something in this app is not working.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="max-md:h-11"
              onClick={() => agent.fix(app.name, problem)}
            >
              <Wrench /> Ask to fix it
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              className="max-md:size-11"
              aria-label="Dismiss"
              onClick={() => setProblem(null)}
            >
              <X />
            </Button>
          </Notice>
        ) : null}
        <Stage
          appId={app.id}
          title={app.name}
          opened={opened.data}
          failed={opened.isError ? errorMessage(opened.error) : null}
          onProblem={(p) =>
            setProblem((now) => now ?? (p.line ? `${p.message} (line ${p.line})` : p.message))
          }
          shared={app.reach !== "private"}
          onReload={reopen}
        />
      </AppShell>
      {showing === "share" ? <ShareAppDialog app={app} close={() => setShowing(null)} /> : null}
      {showing === "rename" ? <RenameAppDialog app={app} close={() => setShowing(null)} /> : null}
      {showing === "review" ? <ReviewAppDialog detail={detail} close={() => setShowing(null)} /> : null}
      {showing === "services" ? <AppServicesDialog app={app} close={() => setShowing(null)} /> : null}
      {showing === "versions" ? (
        <AppVersionsSheet app={app} close={() => setShowing(null)} onRestored={reopen} />
      ) : null}
      <DeleteApp app={app} open={showing === "delete"} close={() => setShowing(null)} />
    </>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-4 py-2 text-sm sm:px-6"
    >
      {children}
    </div>
  );
}

function Stage({
  appId,
  title,
  opened,
  shared,
  failed,
  onProblem,
  onReload,
}: {
  appId: string;
  title: string;
  opened: AppOpened | undefined;
  shared: boolean;
  failed: string | null;
  onProblem: (problem: { message: string; line?: number }) => void;
  onReload: () => void;
}) {
  if (failed)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <p role="alert" className="text-sm">
          {failed}
        </p>
        <Button variant="outline" className="min-h-11" onClick={onReload}>
          Try again
        </Button>
      </div>
    );
  if (!opened)
    return (
      <div className="relative min-h-0 flex-1">
        <AppStarting />
      </div>
    );
  return (
    <AppFrame
      key={opened.url}
      appId={appId}
      title={title}
      opened={opened}
      shared={shared}
      onProblem={onProblem}
      onReload={onReload}
    />
  );
}

function DeleteApp({
  app,
  open,
  close,
}: {
  app: { id: string; name: string; reach: string };
  open: boolean;
  close: () => void;
}) {
  const remove = useDeleteApp();
  const undo = useUndeleteApp();
  const router = useRouter();
  return (
    <SkillConfirmDialog
      open={open}
      testId="app-delete-dialog"
      confirmTestId="app-delete-confirm"
      title={`Delete “${app.name}”?`}
      body={`${app.reach === "private" ? "" : "Everyone you shared it with loses it. "}You can bring it back, with everything in it, for 30 days.`}
      confirmLabel="Delete"
      confirmVariant="destructive"
      pending={remove.isPending}
      error={remove.isError ? errorMessage(remove.error) : null}
      onOpenChange={(next) => !next && close()}
      onConfirm={() =>
        // A promise, not a callback of the page: a refresh may already have taken the deleted app off the screen.
        remove.mutateAsync(app.id).then(
          () => {
            router.push("/mini-apps");
            toast.success(`“${app.name}” deleted`, {
              action: {
                label: "Undo",
                onClick: () => undo.mutateAsync(app.id).catch((error) => toast.error(errorMessage(error))),
              },
            });
          },
          () => {},
        )
      }
    />
  );
}
