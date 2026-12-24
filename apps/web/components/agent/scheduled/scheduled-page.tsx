"use client";

import { type AutomationModel, isKnownTimeZone, type ScheduledItem } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Plus, Repeat2, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AiChatMenu, AiChatMenuItem } from "@/components/ai-chat/ai-chat-header";
import { AutomationEditorSheet } from "@/components/automations/automation-editor-sheet";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { browserTimeZone, useAutomationLive, useTargetOptions } from "@/lib/automation-queries";
import { useModels } from "@/lib/bots-queries";
import { useMe } from "@/lib/queries";
import {
  invalidateScheduled,
  type ScheduledTab,
  useScheduled,
  useScheduledLive,
} from "@/lib/scheduled-queries";
import { AgentPagePane } from "../agent-page-pane";
import { PulseSettings } from "../background/pulse-settings";
import { Routines } from "../background/routines";
import { scheduledPath } from "../model";
import { ScheduledRow, type ScheduledRowContext, scheduleKindOf } from "./scheduled-row";

const TABS: ReadonlyArray<{ value: ScheduledTab; label: string }> = [
  { value: "upcoming", label: "Upcoming" },
  { value: "done", label: "Done" },
];

/** The footer (D-20): webhook and mail automations are not listed here. */
const ELSEWHERE = "Webhook and mail automations are in Bots › Automations.";

/** `?tab=` as a tab; Upcoming for anything else. */
export function scheduledTabOf(value: string | null): ScheduledTab {
  return value === "done" ? "done" : "upcoming";
}

/** A link from Files may open only a task on this agent's own list. */
export function scheduledTaskOf(id: string | null, items: readonly Pick<ScheduledItem, "id">[]) {
  return id && items.some((item) => item.id === id) ? id : null;
}

/** What the editor sheet shows: a new reminder or task for this agent, or an existing item (settings or its runs). */
type EditorState =
  | { kind: "new"; action: "reminder" | "agent_turn" }
  | { kind: "edit"; id: string; tab: "settings" | "runs" };

/**
 * `/agent/<botId>/scheduled` (07.24 D-18, D-20, D-26; AGS2-04, AGS2-05; UI-SPEC § 7): the person's reminders and
 * scheduled tasks on this agent, Upcoming (by next run, paused and needs-attention ones last) and Done (newest first),
 * as URL state `?tab=`. Times are the person's (B4). New reminder (primary) and New task open the automation editor over
 * the page, preset to this agent, Once and the action; a row opens it on that item. Rows stay current from the person's
 * `user:` stream. Webhook and mail automations stay in Bots › Automations, as the footer says.
 */
export function ScheduledPage({
  agent,
  backHref,
}: {
  agent: { id: string; name: string };
  /** The agent's list (phones); null on a wide screen. */
  backHref: string | null;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const params = useSearchParams();
  const tab = scheduledTabOf(params.get("tab"));
  const task = params.get("task");
  const requested = params.get("edit"),
    showRuns = params.get("view") === "runs";
  useScheduledLive();
  useAutomationLive();
  const list = useScheduled(agent.id, tab);
  const items = list.data?.items ?? [];
  const [recurringOnly, setRecurringOnly] = useState(false);
  const recurring = items.filter((item) => scheduleKindOf(item) === "repeats");
  const mixed = recurring.length > 0 && recurring.length < items.length;
  const filtered = recurringOnly && mixed;
  const visibleItems = filtered ? recurring : items;

  const me = useMe({ enabled: false }).data;
  const deviceZone = browserTimeZone();
  const personZone = me?.timeZone && isKnownTimeZone(me.timeZone) ? me.timeZone : deviceZone;
  // Labels for the ids items carry, read only when some item needs them.
  const models = useModels(items.some((i) => !!i.model));
  const targets = useTargetOptions(items.some((i) => i.schedule.kind === "board_date") ? agent.id : null);
  const catalog = models.data?.models ?? [];
  const dateFields = new Map(
    (targets.data?.conversations ?? []).map((c) => [
      c.conversationId,
      new Map((c.dateFields ?? []).map((f) => [f.key, f.label])),
    ]),
  );
  const ctx: ScheduledRowContext = {
    personZone,
    deviceZone,
    now: new Date(),
    modelLabel: (m: AutomationModel) =>
      catalog.find((x) => x.provider === m.provider && x.modelId === m.modelId)?.label ?? m.modelId,
    fieldLabel: (item: ScheduledItem) =>
      item.schedule.kind === "board_date" && item.target.kind === "board"
        ? dateFields.get(item.target.conversationId)?.get(item.schedule.fieldKey)
        : undefined,
  };

  // The sheet keeps its last content while it animates closed (the title never flips back to "New automation").
  const [editor, setEditor] = useState<EditorState>({ kind: "new", action: "reminder" });
  const [editorOpen, setEditorOpen] = useState(false);
  const opened = useRef<string | null>(null);
  const destination = task || requested;
  const selected = scheduledTaskOf(destination, items);
  const ready = !list.isFetching && list.isSuccess;
  const tryDone = !!task && tab === "upcoming";
  useEffect(() => {
    if (!destination) {
      opened.current = null;
      return;
    }
    if (!ready || opened.current === destination) return;
    if (!selected) {
      if (tryDone)
        router.replace(scheduledPath(agent.id) + "?tab=done&task=" + encodeURIComponent(destination), {
          scroll: false,
        });
      return;
    }
    opened.current = selected;
    setRecurringOnly(false);
    setEditor({ kind: "edit", id: selected, tab: !task && showRuns ? "runs" : "settings" });
    setEditorOpen(true);
    if (!task)
      router.replace(scheduledPath(agent.id) + (tab === "done" ? "?tab=done" : ""), { scroll: false });
  }, [destination, selected, ready, tryDone, task, showRuns, tab, router, agent.id]);
  const openEditor = (next: EditorState) => {
    setEditor(next);
    setEditorOpen(true);
  };
  const newReminder = () => openEditor({ kind: "new", action: "reminder" });
  const newTask = () => openEditor({ kind: "new", action: "agent_turn" });
  const creating = editor.kind === "new";

  const emptyUpcoming = tab === "upcoming" && list.isSuccess && items.length === 0;
  // With nothing scheduled the empty state holds both buttons: one place per thing (N1).
  const actions = emptyUpcoming ? null : (
    <>
      <Button
        variant="outline"
        size="sm"
        data-testid="scheduled-new-task"
        className="max-sm:hidden max-lg:h-11"
        onClick={newTask}
      >
        <Plus />
        New task
      </Button>
      <Button
        size="sm"
        data-testid="scheduled-new-reminder"
        className="max-sm:hidden max-lg:h-11"
        onClick={newReminder}
      >
        <Plus />
        New reminder
      </Button>
      <NewMenu onReminder={newReminder} onTask={newTask} />
    </>
  );

  const tabs = (
    <div className="mx-auto flex w-full max-w-[45rem] flex-wrap items-center justify-between gap-x-1 pt-2">
      <Tabs
        value={tab}
        onValueChange={(v) => {
          const next = scheduledTabOf(String(v));
          setRecurringOnly(false);
          const path = scheduledPath(agent.id);
          router.replace(next === "upcoming" ? path : `${path}?tab=${next}`, { scroll: false });
        }}
      >
        <TabsList
          aria-label="Jobs"
          data-testid="scheduled-tabs"
          className="h-auto max-w-full flex-wrap max-md:h-auto"
        >
          {TABS.map((t) => (
            <TabsTrigger
              key={t.value}
              value={t.value}
              data-value={t.value}
              className="h-auto max-w-full flex-auto whitespace-normal py-1 [overflow-wrap:anywhere] max-lg:min-h-11 max-lg:px-2 max-md:h-auto max-md:after:inset-y-0"
            >
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {mixed && list.isSuccess ? (
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={filtered}
          data-testid="scheduled-recurring"
          className="gap-1.5 text-muted-foreground aria-pressed:bg-brand-soft aria-pressed:text-brand-soft-foreground max-lg:min-h-11"
          onClick={() => setRecurringOnly(!filtered)}
        >
          <Repeat2 aria-hidden />
          Recurring
          <span className="tabular-nums">{recurring.length}</span>
        </Button>
      ) : null}
    </div>
  );

  let body: ReactNode;
  if (list.isPending) {
    body = (
      <div data-testid="scheduled-loading" aria-busy className="grid gap-px">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} data-skeleton="" className="h-14 rounded-lg" />
        ))}
      </div>
    );
  } else if (list.isError) {
    body = (
      <div
        data-testid="scheduled-error"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3"
      >
        <span className="text-[13px] text-muted-foreground">Couldn't load your scheduled items.</span>
        <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void list.refetch()}>
          <RotateCcw />
          Try again
        </Button>
      </div>
    );
  } else if (items.length === 0) {
    body =
      tab === "upcoming" ? (
        <div data-testid="scheduled-empty" data-tab={tab}>
          <EmptyState
            icon={CalendarClock}
            title="Nothing scheduled"
            description={`Ask ${agent.name} to remind you, or set a reminder or a task here.`}
          >
            <Button data-testid="scheduled-new-reminder" className="max-lg:h-11" onClick={newReminder}>
              <Plus />
              New reminder
            </Button>
            <Button
              variant="outline"
              data-testid="scheduled-new-task"
              className="max-lg:h-11"
              onClick={newTask}
            >
              <Plus />
              New task
            </Button>
          </EmptyState>
        </div>
      ) : (
        <p
          data-testid="scheduled-empty"
          data-tab={tab}
          className="py-16 text-center text-[13px] text-muted-foreground"
        >
          Nothing has ended yet.
        </p>
      );
  } else {
    body = (
      <ul
        aria-label={tab === "done" ? "Done" : "Upcoming"}
        data-testid="scheduled-list"
        className="grid gap-px"
      >
        {visibleItems.map((item) => (
          <ScheduledRow
            key={item.id}
            item={item}
            tab={tab}
            ctx={ctx}
            onOpen={() => openEditor({ kind: "edit", id: item.id, tab: "settings" })}
            onRuns={() => openEditor({ kind: "edit", id: item.id, tab: "runs" })}
          />
        ))}
      </ul>
    );
  }

  return (
    <AgentPagePane
      page="scheduled"
      icon={CalendarClock}
      title="Jobs"
      backHref={backHref}
      actions={actions}
      tabs={tabs}
      status={filtered ? `Showing ${visibleItems.length} of ${items.length} jobs` : ""}
    >
      {destination && ready && !tryDone && !selected ? (
        <p role="status" className="py-2 text-sm">
          This item is unavailable.
        </p>
      ) : null}
      {body}
      <PulseSettings agentId={agent.id} agentName={agent.name} />
      <Routines key={agent.id} agentId={agent.id} agentName={agent.name} />
      {list.isPending ? null : (
        <p className="mt-4 text-center text-[12px] text-muted-foreground">
          <Link
            href="/bots/automations"
            data-testid="scheduled-elsewhere"
            className="rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:inline-flex max-lg:min-h-11 max-lg:items-center"
          >
            {ELSEWHERE}
          </Link>
        </p>
      )}
      <AutomationEditorSheet
        open={editorOpen}
        id={editor.kind === "edit" ? editor.id : null}
        draftId={null}
        tab={editor.kind === "edit" ? editor.tab : "settings"}
        runId={null}
        onTab={(t) => setEditor((e) => (e.kind === "edit" ? { ...e, tab: t } : e))}
        onClose={() => {
          setEditorOpen(false);
          if (task)
            router.replace(scheduledPath(agent.id) + (tab === "done" ? "?tab=done" : ""), { scroll: false });
          invalidateScheduled(qc, editor.kind === "edit" ? editor.id : undefined);
        }}
        onCreated={(a, opts) => {
          setRecurringOnly(false);
          invalidateScheduled(qc, a.id);
          if (opts?.keepOpen) openEditor({ kind: "edit", id: a.id, tab: "settings" });
          else setEditorOpen(false);
        }}
        onOpenRuns={(id) => openEditor({ kind: "edit", id, tab: "runs" })}
        presetAction={creating ? editor.action : undefined}
        presetWhen={creating ? "once" : undefined}
        fixedAgentId={creating ? agent.id : undefined}
        titleOverride={creating ? (editor.action === "reminder" ? "New reminder" : "New task") : undefined}
      />
    </AgentPagePane>
  );
}

/** Below 640 the band's two buttons fold into one `+` (44 × 44) opening New reminder · New task (UI-SPEC § 7.1). */
function NewMenu({ onReminder, onTask }: { onReminder: () => void; onTask: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sm:hidden">
      <AiChatMenu
        title="New"
        open={open}
        onOpenChange={setOpen}
        testId="scheduled-new-menu"
        trigger={
          <Button size="icon-sm" aria-label="New" data-testid="scheduled-new" className="size-11">
            <Plus />
          </Button>
        }
      >
        <AiChatMenuItem icon={<Plus />} testId="scheduled-new-reminder-item" onSelect={onReminder}>
          New reminder
        </AiChatMenuItem>
        <AiChatMenuItem icon={<Plus />} testId="scheduled-new-task-item" onSelect={onTask}>
          New task
        </AiChatMenuItem>
      </AiChatMenu>
    </div>
  );
}
