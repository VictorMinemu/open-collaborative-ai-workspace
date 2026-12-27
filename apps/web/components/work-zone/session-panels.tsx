"use client";

import type { WorkSession, WorkSessionBrowserState, WorkSessionDetail } from "@ocw/contracts";
import { Activity, FileDiff, Files, Globe, ListOrdered, SquareTerminal, Users, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { LiveSession } from "@/lib/use-live-session";
import { cn } from "@/lib/utils";
import type { WorkSessionScope } from "@/lib/workzone-queries";
import { ActivityPanel } from "./activity-panel";
import { WorkLivePanel } from "./browser/work-live-panel";
import { ChangesPanel } from "./changes-panel";
import { FilesPanel } from "./files-panel";
import { hostAvailable } from "./meta";
import { QueuePanel } from "./queue-panel";
import { ScratchChangesState } from "./scratch";
import { type SessionFollow, SessionPeople, type SessionRoster } from "./session-people";
import { SessionUsagePanel } from "./session-usage";
import { TerminalPanel, type TerminalScroll } from "./terminal-panel";

export type PanelTab =
  | "queue"
  | "changes"
  | "activity"
  | "browser"
  | "people"
  | "terminal"
  | "context"
  | "files";

/** The button in the page that opens a panel, whichever header is on screen. */
function openerOf(tab: PanelTab) {
  if (tab === "people") return '[data-testid="session-people-button"]';
  if (tab === "context") return '[data-testid="session-usage"]';
  return `[data-testid="tab-${tab}"], [data-testid="open-${tab}"]`;
}

function headerPanel(tab: PanelTab) {
  return tab === "people" || tab === "context";
}

/**
 * The session's panel tabs (07.13-16, D-15): Browser joins Queue and Changes only while the session's browser is
 * available (policy, device opt-in and capability all on); an older API sends no `browser` and gets no tab.
 */
export function panelTabsOf(
  browser: WorkSessionBrowserState | undefined,
  showChanges = false,
  hasTimeline = false,
  canReadTerminal = false,
  canReadFiles = false,
): PanelTab[] {
  const tabs: PanelTab[] = ["queue"];
  if (showChanges) tabs.push("changes");
  if (hasTimeline) tabs.push("activity");
  if (canReadTerminal) tabs.push("terminal");
  if (canReadFiles) tabs.push("files");
  if (browser?.status === "available") tabs.push("browser");
  return tabs;
}

const PANEL_TITLE: Record<PanelTab, string> = {
  queue: "Queue",
  changes: "Changes",
  activity: "Activity",
  browser: "Browser",
  terminal: "Terminal",
  files: "Files",
  people: "People",
  context: "Context",
};
const PANEL_ICON: Record<PanelTab, ReactNode> = {
  queue: <ListOrdered />,
  changes: <FileDiff />,
  activity: <Activity />,
  browser: <Globe />,
  terminal: <SquareTerminal />,
  files: <Files />,
  people: <Users />,
  context: null,
};

const PANEL_KEY = "ocw.wz.panel";

/** A preference cannot authorize a checkout or initiate a live browser connection. */
export function restoreSessionPanel(
  read: string | null | (() => string | null),
  allowed: readonly PanelTab[],
): PanelTab | null {
  try {
    const value = typeof read === "function" ? read() : read;
    return (value === "queue" || value === "changes") && allowed.includes(value) ? value : null;
  } catch {
    return null;
  }
}

function rememberPanel(tab: PanelTab | null) {
  try {
    if (tab === "queue" || tab === "changes") window.localStorage.setItem(PANEL_KEY, tab);
    else window.localStorage.removeItem(PANEL_KEY);
  } catch {
    // A blocked preference store must not disable the controls.
  }
}

export function retainHiddenChoice(
  tab: PanelTab,
  wide: boolean,
  checkingChanges: boolean,
  wasDocked = false,
) {
  return tab === "changes" && (wide || checkingChanges || wasDocked);
}

/** One selection drives both layouts. Only a deliberate open can start Browser.
 * Keeping a hidden Changes preference lets a wide view recover from a temporary
 * denial once the new detail explicitly permits it again. */
export function useSessionPanel(
  wide: boolean,
  browser: WorkSessionBrowserState | undefined,
  showChanges: boolean,
  hasTimeline: boolean,
  checkingChanges: boolean,
) {
  const allowed = panelTabsOf(browser, showChanges, hasTimeline);
  const [choice, setChoice] = useState<PanelTab | null>(() =>
    wide ? restoreSessionPanel(() => window.localStorage.getItem(PANEL_KEY), allowed) : null,
  );
  // The header opens People and Context directly. Neither is a tab or a saved preference.
  const selected =
    choice && (headerPanel(choice) || choice === "terminal" || choice === "files" || allowed.includes(choice))
      ? choice
      : null;
  const invoker = useRef<HTMLElement | null>(null);
  /** The person closed the panel; a panel that was taken away gives the focus to the title instead. */
  const closed = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(selected);
  const dockedChanges = useRef(false);
  const [withdrawn, setWithdrawn] = useState(false);
  const open = useCallback(
    (tab: PanelTab, trigger?: HTMLElement) => {
      const active = trigger ?? document.activeElement;
      if (
        active instanceof HTMLElement &&
        (root.current?.contains(active) || active.closest("[data-session-bar]")) &&
        !active.closest('[data-testid="session-panel"]')
      )
        invoker.current = active;
      closed.current = false;
      setWithdrawn(false);
      setChoice(tab);
      if (wide && !headerPanel(tab)) rememberPanel(tab);
    },
    [wide],
  );
  const close = useCallback(() => {
    closed.current = true;
    setChoice(null);
    if (!choice || !headerPanel(choice)) rememberPanel(null);
  }, [choice]);
  const returnToTimeline = useCallback(
    (key: string) => {
      const target = root.current?.querySelector<HTMLElement>(`[data-stream-key="${CSS.escape(key)}"]`);
      if (target) invoker.current = target;
      close();
    },
    [close],
  );
  useLayoutEffect(() => {
    if (!choice || selected) {
      // A resize while the panel is hidden must not erase the desktop choice.
      // Retain only the preference. Rendering still needs a fresh permission.
      dockedChanges.current = selected === "changes" && wide;
      return;
    }
    // A policy event may only concern another viewer. Wait for this viewer's
    // fresh decision before forgetting a phone sheet.
    if (!retainHiddenChoice(choice, wide, checkingChanges, dockedChanges.current)) setChoice(null);
    setWithdrawn(choice === "changes" && !checkingChanges);
  }, [choice, selected, wide, checkingChanges]);
  useLayoutEffect(() => {
    const lost = selected ? null : previous.current;
    previous.current = selected;
    if (!lost) return;
    const target = invoker.current;
    const frame = requestAnimationFrame(() => {
      // On a phone the title and the buttons are in the shell's top bar, outside this view.
      const page = root.current?.ownerDocument ?? document;
      const heading = page.querySelector<HTMLElement>('[data-testid="session-title"]');
      if (!heading) return;
      // Turning the screen can swap the header: the button that opens this panel now stands for the one that is gone.
      const now =
        closed.current && target && !target.isConnected
          ? (page.querySelector<HTMLElement>(openerOf(lost)) ??
            page.querySelector<HTMLElement>(
              '[data-session-bar] [aria-haspopup="dialog"][aria-label="Session actions"]',
            ))
          : target;
      const focus = now?.getClientRects().length ? now : heading;
      focus.focus();
      if (focus.hasAttribute("data-stream-key")) focus.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  return {
    root,
    selected,
    open,
    close,
    returnToTimeline,
    changesWithdrawn: withdrawn && !showChanges && !selected,
  };
}

interface PanelContentProps {
  onRefreshUsage: () => void;
  usage: WorkSessionDetail["sessionUsage"];
  people: SessionRoster;
  follow: SessionFollow;
  tab: PanelTab;
  session: WorkSession;
  state: LiveSession;
  detail: WorkSessionDetail;
  scope: WorkSessionScope;
  takeRequest: number;
  canPrompt: boolean;
  canViewChanges: boolean;
  onReturn: (key: string) => void;
}

/** One panel's content: the side panel on wide screens and the sheet below share it. */
function PanelBody({
  files,
  terminalScroll,
  onRefreshUsage,
  usage,
  people,
  follow,
  tab,
  session,
  state,
  takeRequest,
  canPrompt,
  canViewChanges,
  scope,
  detail,
  onReturn,
}: PanelContentProps & {
  files: WorkSessionDetail["fileAccess"];
  terminalScroll: RefObject<TerminalScroll | undefined>;
}) {
  if (scope.id !== session.id || detail.session.id !== session.id || !scope.current()) return null;
  if (tab === "terminal")
    return detail.viewerCan?.includes("work_session.terminal_view") && state.session.id === session.id ? (
      <TerminalPanel key={scope.generation} state={state} position={terminalScroll} />
    ) : null;
  if (tab === "files") {
    const artifacts =
      !state.rightsPending &&
      !!scope.viewer &&
      detail.viewerCan?.includes("work_session.files_view") === true;
    if (!files && !artifacts) return null;
    const canMention = !!files?.promptFileRefs && detail.viewerCan?.includes("work_session.prompt") === true;
    const canPublish =
      artifacts &&
      detail.viewerCan?.includes("work_session.files_share") === true &&
      detail.viewerCan.includes("work_session.files_request") &&
      detail.viewerCan.includes("work_session.prompt");
    return (
      <FilesPanel
        key={`${scope.generation}:${files?.checkoutGeneration}:${canMention}:${canPublish}`}
        scope={scope}
        userId={people.me}
        checkoutGeneration={files?.checkoutGeneration}
        canMention={canMention}
        canPublish={canPublish}
        artifacts={artifacts}
        online={hostAvailable(session)}
      />
    );
  }
  if (tab === "context")
    return <SessionUsagePanel session={session} usage={usage} onRetry={onRefreshUsage} />;
  if (tab === "people") return <SessionPeople people={people} follow={follow} />;
  if (tab === "activity")
    return <ActivityPanel key={session.id} state={state} scope={scope} onReturn={onReturn} />;
  if (tab === "browser")
    return session.browser?.status === "available" ? (
      <WorkLivePanel key={session.id} session={session} takeRequest={takeRequest} />
    ) : null;
  if (tab === "changes") {
    if (session.scratch) return <ScratchChangesState />;
    if (!canViewChanges || !detail.viewerCan?.includes("work_session.diff_view")) {
      return (
        <p role="status" className="text-sm text-muted-foreground">
          You can’t view changes in this session.
        </p>
      );
    }
    return (
      <ChangesPanel
        editor={
          files
            ? {
                scope,
                checkoutGeneration: files.checkoutGeneration,
                canMention:
                  files.promptFileRefs && detail.viewerCan?.includes("work_session.prompt") === true,
              }
            : undefined
        }
        privateFolder={session.id === session.projectId}
        repository={{ projectId: session.projectId, projectName: session.projectName }}
        sessionId={session.id}
        live={state.changes}
        deviceOnline={session.deviceOnline}
      />
    );
  }
  return (
    <QueuePanel
      session={session}
      prompts={state.prompts}
      promptActions={state.promptActions}
      canPrompt={canPrompt}
    />
  );
}

export function PanelTabs({
  tab,
  onTab,
  queued,
  changesCount,
  showChanges,
  hasTimeline,
  canReadTerminal,
  canReadFiles,
  browser,
  className,
  wide,
  onClose,
  children,
}: {
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  queued: number;
  changesCount: number;
  showChanges?: boolean;
  hasTimeline?: boolean;
  canReadTerminal?: boolean;
  canReadFiles?: boolean;
  browser: WorkSessionBrowserState | undefined;
  className?: string;
  wide?: boolean;
  onClose?: () => void;
  children?: ReactNode;
}) {
  function closeOnEscape(event: KeyboardEvent) {
    if (onClose && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }
  const closer = onClose ? (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label="Close panel"
      className="size-[44px] shrink-0"
      onClick={onClose}
    >
      <X />
    </Button>
  ) : null;
  if (headerPanel(tab)) {
    return (
      <div
        role="group"
        aria-label={PANEL_TITLE[tab]}
        className="flex min-h-0 flex-1 flex-col"
        onKeyDown={closeOnEscape}
      >
        <div className="flex items-center justify-between border-b pl-4">
          <h2
            data-testid={`${tab}-heading`}
            tabIndex={-1}
            className="rounded-sm text-sm font-semibold focus-visible:ring-2 focus-visible:ring-ring"
          >
            {PANEL_TITLE[tab]}
          </h2>
          {closer}
        </div>
        {tab === "context" ? (
          <div
            role="region"
            aria-label="Usage details"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: usage can overflow without any interactive descendants.
            tabIndex={0}
            className="scrollbar-thin min-h-0 min-w-0 overflow-y-auto overscroll-contain p-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {children}
          </div>
        ) : (
          <div className="scrollbar-thin min-w-0 overflow-y-auto p-4">{children}</div>
        )}
      </div>
    );
  }
  const counts: Record<PanelTab, number> = {
    queue: queued,
    changes: changesCount,
    activity: 0,
    browser: 0,
    terminal: 0,
    files: 0,
    people: 0,
    context: 0,
  };
  const tabs = panelTabsOf(browser, showChanges, hasTimeline, canReadTerminal, canReadFiles);
  if (tab === "files" && !canReadFiles && closer)
    return (
      <div
        role="group"
        aria-label="Files"
        onKeyDown={closeOnEscape}
        className="flex items-center justify-between gap-2 border-b pl-4"
      >
        <p role="status" className="text-sm text-muted-foreground">
          Files are unavailable while access is checked.
        </p>
        {closer}
      </div>
    );
  if (!tabs.includes(tab)) return null;
  return (
    <Tabs
      variant="underline"
      value={tab}
      className={cn("min-h-0 flex-1", className)}
      onValueChange={(value) => {
        const next = tabs.find((key) => key === value);
        if (next) onTab(next);
      }}
      onKeyDown={closeOnEscape}
    >
      <div className="flex min-w-0 shrink-0 items-center border-b">
        <TabsList aria-label="Session panels" activateOnFocus={false} className="flex-1 border-0">
          {tabs.map((key) => (
            <TabsTrigger
              key={key}
              value={key}
              data-testid={wide ? `panel-tab-${key}` : `tab-${key}`}
              onFocus={(event) => event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })}
              className="min-w-[44px] px-2 text-[13px] motion-reduce:transition-none [&_svg]:size-4"
            >
              {PANEL_ICON[key]}
              {PANEL_TITLE[key]}
              {counts[key] > 0 ? (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums">
                  {counts[key]}
                </span>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
        {closer}
      </div>
      <TabsContent
        key={tab}
        value={tab}
        className="scrollbar-thin min-w-0 overflow-y-auto p-4 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        {children}
      </TabsContent>
    </Tabs>
  );
}

interface SessionPanelsProps extends PanelContentProps {
  wide: boolean;
  hasTimeline: boolean;
  onTab: (tab: PanelTab) => void;
  onClose: () => void;
  queued: number;
  changesCount: number;
  showChanges: boolean;
}

/** The tab owns the subscription. Replacing its dock or sheet must not
 * retire the active command or discard a scheduled batch. */
export function terminalSubscription(tab: PanelTab, allowed: boolean, state: LiveSession) {
  return tab === "terminal" && allowed && !state.rightsPending && hostAvailable(state.session)
    ? state.openTerminal
    : undefined;
}

interface QueueFocus {
  id: string;
  action: string;
  selection?: { start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] };
}

export function restoreQueueFocus(panel: HTMLElement, saved: QueueFocus) {
  const row = Array.from(panel.querySelectorAll<HTMLElement>("[data-prompt-id]")).find(
    (item) => item.dataset.promptId === saved.id,
  );
  const match = Array.from(
    row?.querySelectorAll<HTMLElement>("[data-queue-control]:not(:disabled)") ?? [],
  ).find((control) => control.dataset.queueControl === saved.action);
  if (match && saved.action === "draft" && saved.selection) {
    const { start, end, direction } = saved.selection;
    (match as HTMLTextAreaElement).setSelectionRange(start, end, direction);
  }
  return match;
}

export function SessionPanels({
  wide,
  hasTimeline,
  onTab,
  onClose,
  queued,
  changesCount,
  showChanges,
  ...content
}: SessionPanelsProps) {
  const { tab, session } = content;
  const current =
    content.scope.current() &&
    content.scope.id === session.id &&
    content.state.session.id === session.id &&
    content.detail.session.id === session.id &&
    !content.state.rightsPending;
  const files =
    current && content.scope.viewer && hostAvailable(session) && content.detail.fileAccess?.sessionFiles
      ? content.detail.fileAccess
      : undefined;
  const canReadFiles =
    !!files ||
    (current &&
      !!content.scope.viewer &&
      content.detail.viewerCan?.includes("work_session.files_view") === true);
  const canReadTerminal =
    current &&
    content.state.canReadTerminal === true &&
    content.detail.viewerCan?.includes("work_session.terminal_view") === true;
  const terminalScroll = useRef<TerminalScroll | undefined>(undefined);
  const subscribe = terminalSubscription(tab, canReadTerminal, content.state);
  useLayoutEffect(() => {
    if (!subscribe) return;
    const close = subscribe();
    return () => {
      terminalScroll.current = undefined;
      close();
    };
  }, [subscribe]);
  useLayoutEffect(() => {
    if (
      (tab === "terminal" && !canReadTerminal) ||
      (tab === "files" && !canReadFiles && !content.state.rightsPending)
    )
      onClose();
  }, [tab, canReadTerminal, canReadFiles, content.state.rightsPending, onClose]);
  const container = useRef<HTMLDivElement>(null);
  const row = useRef<QueueFocus | null>(null);
  function rememberFocus(target: HTMLElement) {
    const id = target.closest<HTMLElement>("[data-prompt-id]")?.dataset.promptId;
    const action = target.dataset.queueControl;
    if (!id || !action) {
      row.current = null;
      return;
    }
    row.current = { id, action };
    if (target instanceof HTMLTextAreaElement) {
      row.current.selection = {
        start: target.selectionStart,
        end: target.selectionEnd,
        direction: target.selectionDirection,
      };
    }
  }
  function focus() {
    const panel = container.current;
    if (!panel) return null;
    if (headerPanel(tab)) return panel.querySelector<HTMLElement>(`[data-testid="${tab}-heading"]`);
    if (row.current && tab === "queue") {
      const match = restoreQueueFocus(panel, row.current);
      if (match) return match;
    }
    return (
      panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
      panel.querySelector<HTMLElement>('[aria-label="Close panel"]')
    );
  }
  // The dock mounts before Base UI assigns the tab's roving index. Focusing
  // during that first commit can leave every tab at -1. Sheet owns portal focus.
  const dock = useRef<HTMLDivElement | null>(null);
  const priorHeaderPanel = useRef<PanelTab | null>(null);
  useLayoutEffect(() => {
    const mounted = wide ? container.current : null;
    const direct = headerPanel(tab) ? tab : null;
    if (mounted && (mounted !== dock.current || priorHeaderPanel.current !== direct)) {
      const previous = mounted.ownerDocument.activeElement;
      requestAnimationFrame(() => {
        if (
          dock.current === mounted &&
          mounted.isConnected &&
          mounted.ownerDocument.activeElement === previous
        )
          focus()?.focus();
      });
    }
    dock.current = mounted;
    priorHeaderPanel.current = direct;
  });
  const controls = (
    <div
      className="flex min-h-0 flex-1 flex-col"
      ref={container}
      onFocusCapture={(event) => rememberFocus(event.target)}
      onSelectCapture={(event) => {
        if (event.target instanceof HTMLTextAreaElement) rememberFocus(event.target);
      }}
    >
      <PanelTabs
        tab={tab}
        onTab={onTab}
        onClose={onClose}
        queued={queued}
        changesCount={changesCount}
        showChanges={showChanges}
        hasTimeline={hasTimeline}
        canReadTerminal={canReadTerminal}
        canReadFiles={canReadFiles}
        browser={session.browser}
        wide={wide}
      >
        <PanelBody {...content} files={files} terminalScroll={terminalScroll} />
      </PanelTabs>
    </div>
  );
  return wide ? (
    <aside
      className="flex min-h-0 w-[380px] shrink-0 flex-col border-l bg-sidebar/30"
      data-testid="session-panel"
      data-panel={tab}
      aria-label={PANEL_TITLE[tab]}
    >
      {controls}
    </aside>
  ) : (
    <Sheet
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <SheetContent
        side="right"
        data-testid="session-panel"
        data-panel={tab}
        showClose={false}
        initialFocus={focus}
        finalFocus={false}
        className="w-[30rem] max-w-[100vw] motion-reduce:transition-none"
      >
        <SheetTitle className="sr-only">{PANEL_TITLE[tab]}</SheetTitle>
        {controls}
      </SheetContent>
    </Sheet>
  );
}
