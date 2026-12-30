"use client";

import {
  BOT_CONVERSATION_LIMITS,
  BOT_TASK_LIMITS,
  type BotPolicy,
  type BotPolicyView,
  type BuiltinCapability,
  type CapabilityPolicyEntry,
  MAX_DAILY_LIMIT,
  miniAppLimits,
  modelLabel,
  type UpdateBotPolicyRequest,
} from "@ocw/contracts";
import {
  ArrowRight,
  Clock,
  Globe,
  ListChecks,
  Lock,
  type LucideIcon,
  Megaphone,
  NotebookPen,
  RotateCcw,
  Save,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { useModels } from "@/lib/bots-queries";
import { useBotPolicy, useUpdateBotPolicy } from "@/lib/capability-queries";
import { useCan, usePermissions } from "@/lib/permissions";
import { cn, relativeTime } from "@/lib/utils";
import { DelegatedBots } from "./delegated-bots";
import { NumberField, Section, SwitchRow } from "./settings-primitives";

type Draft = Omit<BotPolicy, "updatedAt">;

const CAPABILITIES: Array<{
  name: BuiltinCapability;
  label: string;
  description: string;
  icon: LucideIcon;
  /** Personal bots only live in their owner's DM, so a channel-only capability has no personal column. */
  personalApplies: boolean;
}> = [
  {
    name: "internet",
    label: "Internet",
    description: "Web search and page reading, read-only",
    icon: Globe,
    personalApplies: true,
  },
  {
    name: "memory",
    label: "Memory",
    description: "Remembers facts per person, only in their private chat",
    icon: NotebookPen,
    personalApplies: true,
  },
  {
    name: "dateTime",
    label: "Date & time",
    description: "Knows the asking person's local date and time",
    icon: Clock,
    personalApplies: true,
  },
  {
    name: "replyModeAll",
    label: "Every-message replies",
    description: "Team bots may answer every message in their channels",
    icon: Megaphone,
    personalApplies: false,
  },
  // 07.17.1.1.2 (D-04, PD-20): "Allow long tasks", within the limits of the Long tasks section.
  {
    name: "longTasks",
    label: "Long tasks",
    description: "Bots keep working on long requests by themselves, within the limits below",
    icon: ListChecks,
    personalApplies: true,
  },
];

/** ADR-0151: the organization's maximum over every member's own choice per person. */
const PERSON_MESSAGES: ReadonlyArray<{ value: BotPolicy["personMessages"]; label: string; hint: string }> = [
  {
    value: "always",
    label: "Members decide per person",
    hint: "A member can let a trusted colleague’s requests start at once. Asking first is the default.",
  },
  {
    value: "ask",
    label: "Always ask the member",
    hint: "An agent works on a colleague’s request only after its owner says so each time.",
  },
  {
    value: "notify",
    label: "Only show the message",
    hint: "Agents deliver the message. The member answers it.",
  },
  { value: "off", label: "Off", hint: "Agents do not carry messages between people." },
];

type TaskLimit = keyof BotPolicy["tasks"];

/** The Long tasks limits (07.17.1.1.2 D-04, PD-20), in display order, with the API's bounds. */
export const TASK_FIELDS: Array<{
  key: TaskLimit;
  label: string;
  hint: string;
  min: number;
  max: number;
  testId: string;
}> = [
  {
    key: "maxTurns",
    label: "Turns per task",
    hint: "Each turn also counts toward the bot's daily limit",
    min: 1,
    max: BOT_TASK_LIMITS.maxTurnsCap,
    testId: "policy-task-max-turns",
  },
  {
    key: "maxHours",
    label: "Hours per task",
    hint: "A task stops when its time runs out",
    min: 1,
    max: BOT_TASK_LIMITS.maxHoursCap,
    testId: "policy-task-max-hours",
  },
  {
    key: "maxRunning",
    label: "Tasks running at once",
    hint: "At 0 no new task starts; running ones go on",
    min: 0,
    max: BOT_TASK_LIMITS.maxRunningCap,
    testId: "policy-task-max-running",
  },
];

/** What the API would refuse for one limit (null = valid), shown as soon as it is typed. */
export function taskLimitError(value: number, min: number, max: number): string | null {
  return Number.isInteger(value) && value >= min && value <= max
    ? null
    : `Enter a whole number from ${min} to ${max}.`;
}

type ConversationSwitch = Exclude<keyof BotPolicy["conversations"], "keepRecentTokens">;

/** Settings › Bot policy › Conversations (quick 261113-id6): how long conversations are summarized, in display order. */
export const CONVERSATION_SWITCHES: Array<{ key: ConversationSwitch; label: string; hint: string }> = [
  {
    key: "strictSummaries",
    label: "Strict summaries",
    hint: "Refuses a summary that drops required facts. A long conversation can then get stuck.",
  },
  {
    key: "keepIdentifiers",
    label: "Keep exact identifiers in summaries",
    hint: "Ids, codes and order numbers stay word for word, at the cost of longer summaries.",
  },
  {
    key: "freshSessionOnFailure",
    label: "Start a fresh session when a summary fails",
    hint: "The bot keeps the recent messages of the chat.",
  },
];

const KEEP_TOKENS_MIN = BOT_CONVERSATION_LIMITS.keepRecentTokensMin;
const KEEP_TOKENS_MAX = BOT_CONVERSATION_LIMITS.keepRecentTokensMax;

export const toDraft = ({
  updatedAt: _u,
  availableSearchProviders: _a,
  registryList: _l,
  ...rest
}: BotPolicyView): Draft => rest;
// Web search owns the provider. Keep it in a compatible draft, but ignore it in both dirty checks and saves.
const same = (a: Draft, b: Draft) =>
  JSON.stringify({ ...a, searchProvider: b.searchProvider }) === JSON.stringify(b);

/**
 * The PUT body: only what differs from the saved policy (the API merges capabilities per capability and `tasks` per
 * limit), so changing one limit sends `{ tasks: { maxTurns: 12 } }`. "Every model" sends the empty list.
 */
export function toPolicyBody(draft: Draft, saved: Draft, restrictModels: boolean): UpdateBotPolicyRequest {
  const body: UpdateBotPolicyRequest = {};
  const capabilities: NonNullable<UpdateBotPolicyRequest["capabilities"]> = {};
  for (const name of Object.keys(draft.capabilities) as BuiltinCapability[]) {
    const next = draft.capabilities[name];
    const before = saved.capabilities[name];
    if (next.orgWide !== before.orgWide || next.personal !== before.personal) capabilities[name] = next;
  }
  if (Object.keys(capabilities).length > 0) body.capabilities = capabilities;
  if (draft.maxPersonalBotsPerUser !== saved.maxPersonalBotsPerUser) {
    body.maxPersonalBotsPerUser = draft.maxPersonalBotsPerUser;
  }
  if (draft.personalDailyLimitMax !== saved.personalDailyLimitMax) {
    body.personalDailyLimitMax = draft.personalDailyLimitMax;
  }
  const models = restrictModels ? draft.personalAllowedModels : [];
  if (models.join("\n") !== saved.personalAllowedModels.join("\n")) body.personalAllowedModels = models;
  const tasks: NonNullable<UpdateBotPolicyRequest["tasks"]> = {};
  for (const { key } of TASK_FIELDS) {
    if (draft.tasks[key] !== saved.tasks[key]) tasks[key] = draft.tasks[key];
  }
  if (Object.keys(tasks).length > 0) body.tasks = tasks;
  const conversations: NonNullable<UpdateBotPolicyRequest["conversations"]> = {};
  for (const key of Object.keys(draft.conversations) as Array<keyof Draft["conversations"]>) {
    if (draft.conversations[key] !== saved.conversations[key]) {
      Object.assign(conversations, { [key]: draft.conversations[key] });
    }
  }
  if (Object.keys(conversations).length > 0) body.conversations = conversations;
  if (draft.personMessages !== saved.personMessages) body.personMessages = draft.personMessages;
  if (draft.pulseEnabled !== saved.pulseEnabled) body.pulseEnabled = draft.pulseEnabled;
  if (draft.memberRegistryInstalls !== saved.memberRegistryInstalls) {
    body.memberRegistryInstalls = draft.memberRegistryInstalls;
  }
  return body;
}

/** The public list's line next to its switch (07.41-12, D-04), in plain words (D-05). */
export function publicListLine(list: BotPolicyView["registryList"], now: number = Date.now()): string {
  switch (list.state) {
    case "off":
      return "Off for this installation";
    case "never":
      return "Not updated yet";
    case "error":
      return "Couldn't update: we'll try again within the hour";
    case "ok":
      return list.lastOkAt ? `Updated ${relativeTime(list.lastOkAt, now)}` : "Not updated yet";
  }
}

/**
 * Settings › Bot policy (D-06, D-09, D-11; BOT-01/05): what every bot of the organization may do, what
 * personal bots additionally may do, a link to Web search and the personal-bot limits. One Save; the API
 * re-decides every bot from its next reply. Admins only (`bot.manage`).
 */
export function BotPolicySettings() {
  const permissions = usePermissions();
  const canManage = useCan("bot.manage");
  const canReview = useCan("rule.manage");
  const policy = useBotPolicy(canManage);
  if (!canManage && canReview) return <DelegatedBots />;

  if (!canManage) {
    return permissions.isPending ? (
      <Skeleton className="h-40 rounded-2xl" />
    ) : (
      <div className="rounded-xl border border-dashed px-4 py-10 text-center text-muted-foreground text-sm">
        Only workspace admins can manage the bot policy.
      </div>
    );
  }
  if (policy.isPending) {
    return (
      <div className="grid gap-3">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-64 rounded-2xl" />
        <Skeleton className="h-28 rounded-2xl" />
      </div>
    );
  }
  if (policy.isError) {
    return (
      <div className="rounded-xl border bg-card">
        <ServerUnreachable onRetry={() => policy.refetch()} retrying={policy.isFetching} />
      </div>
    );
  }
  return (
    <div className="grid min-w-0 gap-8">
      {canReview && <DelegatedBots />}
      <PolicyForm policy={policy.data} />
    </div>
  );
}

/** `initialTasks` and `initialConversations` seed typed values (tests render a typed value without a DOM). */
export function PolicyForm({
  policy,
  initialTasks,
  initialConversations,
}: {
  policy: BotPolicyView;
  initialTasks?: Partial<BotPolicy["tasks"]>;
  initialConversations?: Partial<BotPolicy["conversations"]>;
}) {
  const save = useUpdateBotPolicy();
  const models = useModels();
  const saved = toDraft(policy);
  const [draft, setDraft] = useState<Draft>(() => ({
    ...saved,
    tasks: { ...saved.tasks, ...initialTasks },
    conversations: { ...saved.conversations, ...initialConversations },
  }));
  const [errors, setErrors] = useState<{ maxBots?: string; dailyMax?: string; models?: string }>({});
  const [restrictModels, setRestrictModels] = useState(saved.personalAllowedModels.length > 0);
  const dirty = !same(draft, saved) || restrictModels !== saved.personalAllowedModels.length > 0;
  // The Long tasks limits are checked as they are typed: an invalid one shows its sentence and turns Save off.
  const taskErrors = Object.fromEntries(
    TASK_FIELDS.map((f) => [f.key, taskLimitError(draft.tasks[f.key], f.min, f.max)]),
  ) as Record<TaskLimit, string | null>;
  // Quick 261113-id6: the recent history kept, checked the same way.
  const keepTokensError = taskLimitError(
    draft.conversations.keepRecentTokens,
    KEEP_TOKENS_MIN,
    KEEP_TOKENS_MAX,
  );
  const limitsInvalid = Object.values(taskErrors).some((e) => e !== null) || keepTokensError !== null;
  const setConversations = (patch: Partial<Draft["conversations"]>) =>
    setDraft((d) => ({ ...d, conversations: { ...d.conversations, ...patch } }));

  // Leaving the page with unsaved changes asks first.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const setCap = (cap: BuiltinCapability, patch: Partial<CapabilityPolicyEntry>) =>
    setDraft((d) => ({
      ...d,
      capabilities: { ...d.capabilities, [cap]: { ...d.capabilities[cap], ...patch } },
    }));

  function reset() {
    setDraft(saved);
    setRestrictModels(saved.personalAllowedModels.length > 0);
    setErrors({});
  }

  async function submit() {
    const next: typeof errors = {};
    if (
      !Number.isInteger(draft.maxPersonalBotsPerUser) ||
      draft.maxPersonalBotsPerUser < 0 ||
      draft.maxPersonalBotsPerUser > 20
    ) {
      next.maxBots = "Enter a whole number from 0 to 20";
    }
    if (
      !Number.isInteger(draft.personalDailyLimitMax) ||
      draft.personalDailyLimitMax < 1 ||
      draft.personalDailyLimitMax > MAX_DAILY_LIMIT
    ) {
      next.dailyMax = `Enter a whole number from 1 to ${MAX_DAILY_LIMIT.toLocaleString()}`;
    }
    if (restrictModels && draft.personalAllowedModels.length === 0) {
      next.models = "Pick at least one model, or allow every model";
    }
    setErrors(next);
    if (Object.keys(next).length > 0 || limitsInvalid) return;
    try {
      const updated = await save.mutateAsync(toPolicyBody(draft, saved, restrictModels));
      setDraft(toDraft(updated));
      setRestrictModels(updated.personalAllowedModels.length > 0);
      toast.success("Bot policy saved", { description: "Every bot follows it from its next reply." });
    } catch (err) {
      toast.error("Could not save the bot policy", { description: errorMessage(err) });
    }
  }

  const modelList = models.data?.models ?? [];

  return (
    <div className="grid gap-8" data-testid="bot-policy-settings">
      {policy.miniAppsAvailable !== undefined && (
        <Section
          title="Mini apps"
          description="App access follows organization rules and the permissions of everyone in the conversation."
        >
          <div className="grid gap-2 rounded-2xl border bg-card p-4 text-sm shadow-xs">
            {!policy.miniAppsAvailable ? (
              <p>Separate viewer and object storage required.</p>
            ) : (
              <>
                <p>
                  Each turn allows up to {miniAppLimits.botDrafts} draft, {miniAppLimits.botReads} reads and{" "}
                  {miniAppLimits.botChanges} changes within the overall tool limit.
                </p>
                <p className="text-muted-foreground">
                  Tool approvals apply to individual changes. Only people can publish an app or grant access.
                  Each bot and person can draft up to {miniAppLimits.botDailyDrafts} apps a day through these
                  tools.
                </p>
              </>
            )}
          </div>
        </Section>
      )}
      <Section
        title="Capabilities"
        description="What bots may do. Personal bots follow the stricter of both columns."
      >
        <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
          <div
            aria-hidden
            className="hidden grid-cols-[minmax(0,1fr)_7.5rem_7.5rem] items-center gap-4 border-b bg-muted/40 px-4 py-2 font-medium text-[11px] text-muted-foreground uppercase tracking-wider sm:grid"
          >
            <span>Capability</span>
            <span className="text-center">All bots</span>
            <span className="text-center">Personal bots</span>
          </div>
          <ul className="divide-y">
            {CAPABILITIES.map((c) => {
              const entry = draft.capabilities[c.name];
              return (
                <li
                  key={c.name}
                  data-testid={`policy-row-${c.name}`}
                  className="grid gap-3 px-4 py-3.5 sm:grid-cols-[minmax(0,1fr)_7.5rem_7.5rem] sm:items-center sm:gap-4"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      aria-hidden
                      className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground"
                    >
                      <c.icon className="size-4" />
                    </span>
                    <span className="min-w-0">
                      <span className="block font-medium text-sm">{c.label}</span>
                      <span className="block text-muted-foreground text-xs leading-snug">
                        {c.description}
                      </span>
                    </span>
                  </div>
                  <div className="ml-11 grid grid-cols-2 gap-2 sm:contents">
                    <PolicySwitch
                      label="All bots"
                      ariaLabel={`${c.label}: all bots`}
                      checked={entry.orgWide}
                      onChange={(orgWide) => setCap(c.name, { orgWide })}
                      testId={`policy-${c.name}-orgWide`}
                    />
                    {c.personalApplies ? (
                      <PolicySwitch
                        label="Personal"
                        ariaLabel={`${c.label}: personal bots`}
                        checked={entry.orgWide && entry.personal}
                        disabled={!entry.orgWide}
                        hint={entry.orgWide ? undefined : "Off for every bot"}
                        onChange={(personal) => setCap(c.name, { personal })}
                        testId={`policy-${c.name}-personal`}
                      />
                    ) : (
                      <span
                        className="flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-dashed px-2 py-2 text-muted-foreground text-xs sm:border-0 sm:p-0"
                        data-testid={`policy-${c.name}-personal-na`}
                        title="Personal bots only answer in their owner's private chat"
                      >
                        <Lock className="size-3 shrink-0" aria-hidden />
                        <span className="sr-only">Personal bots: </span>
                        Private chat only
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </Section>

      <Section
        title="Long tasks"
        description="Limits for each long task, and how many may run at once in the organization."
      >
        <div className="grid gap-4 rounded-2xl border bg-card p-4 shadow-xs sm:grid-cols-2 xl:grid-cols-3">
          {TASK_FIELDS.map((f) => (
            <NumberField
              key={f.key}
              label={f.label}
              hint={f.hint}
              value={draft.tasks[f.key]}
              min={f.min}
              max={f.max}
              error={taskErrors[f.key] ?? undefined}
              onChange={(value) => setDraft((d) => ({ ...d, tasks: { ...d.tasks, [f.key]: value } }))}
              testId={f.testId}
              touch
            />
          ))}
        </div>
      </Section>

      <Section
        title="Conversations"
        description="How bots summarize a conversation that outgrows their model's memory."
      >
        <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
          <ul className="divide-y">
            {CONVERSATION_SWITCHES.map((c) => (
              <SwitchRow
                key={c.key}
                label={c.label}
                hint={c.hint}
                checked={draft.conversations[c.key]}
                onChange={(value) => setConversations({ [c.key]: value })}
                testId={`policy-conversations-${c.key}`}
              />
            ))}
          </ul>
          <div className="border-t p-4 sm:max-w-sm">
            <NumberField
              label="Recent history kept"
              hint="Tokens of the latest messages kept word for word"
              value={draft.conversations.keepRecentTokens}
              min={KEEP_TOKENS_MIN}
              max={KEEP_TOKENS_MAX}
              error={keepTokensError ?? undefined}
              onChange={(keepRecentTokens) => setConversations({ keepRecentTokens })}
              testId="policy-conversations-keep-recent-tokens"
              touch
            />
          </div>
        </div>
      </Section>

      <Section title="Web search">
        <div
          className="flex min-h-14 flex-col gap-3 rounded-2xl border bg-card px-4 py-3 sm:flex-row sm:items-center"
          data-testid="policy-web-search"
        >
          <p className="flex flex-1 items-center gap-3 text-sm">
            <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            Bots with Internet search and read the web with the providers set in Web search.
          </p>
          <Link
            href="/settings/web-search"
            data-testid="policy-web-search-link"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "w-full max-lg:h-11 sm:w-auto")}
          >
            Open Web search <ArrowRight aria-hidden />
          </Link>
        </div>
      </Section>

      <Section title="Connections" description="What members may connect by asking their bots.">
        <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
          <ul className="divide-y">
            <PublicListRow
              checked={draft.memberRegistryInstalls}
              list={policy.registryList}
              onChange={(memberRegistryInstalls) => setDraft((d) => ({ ...d, memberRegistryInstalls }))}
            />
          </ul>
        </div>
      </Section>

      <Section
        title="Pulse"
        description="Each member’s own agent may write to them first, in their private chat, when something about their work is worth it."
      >
        <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
          <ul className="divide-y">
            <SwitchRow
              label="Agents may write first"
              hint="Starts for every member with a personal agent. Each one can change it, pause it or turn it off for themselves."
              checked={draft.pulseEnabled}
              onChange={(pulseEnabled) => setDraft((d) => ({ ...d, pulseEnabled }))}
              testId="policy-pulse"
            />
          </ul>
          <ul className="grid list-disc gap-1 border-t bg-muted/40 py-3 pr-4 pl-8 text-muted-foreground text-xs">
            <li>Only in each member’s working hours, up to 5 messages a day unless they change it.</li>
            <li>It looks at what the member already sees, and does nothing until they answer.</li>
            <li>It uses each agent’s own model, within its daily limits.</li>
            <li>Turning it off stops it for everyone. Nobody’s own choice is lost.</li>
          </ul>
        </div>
      </Section>

      <Section
        title="Messages between people"
        description="The most a member may let their agent do when a colleague asks something through theirs."
      >
        <div className="grid gap-2 rounded-2xl border bg-card p-4 shadow-xs">
          <Select
            items={PERSON_MESSAGES.map(({ value, label }) => ({ value, label }))}
            value={draft.personMessages}
            onValueChange={(v) => {
              if (v !== null) setDraft((d) => ({ ...d, personMessages: v as BotPolicy["personMessages"] }));
            }}
          >
            <SelectTrigger
              aria-label="Messages between people"
              aria-describedby="person-messages-hint"
              data-testid="policy-person-messages"
              className="h-11 w-full sm:h-9 sm:max-w-sm"
            />
            <SelectContent>
              {PERSON_MESSAGES.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id="person-messages-hint" className="text-muted-foreground text-xs">
            {PERSON_MESSAGES.find((o) => o.value === draft.personMessages)?.hint}
          </p>
        </div>
      </Section>

      <Section
        title="Personal bot limits"
        description="Limits for the private assistant each member can create."
      >
        <div className="grid gap-4 rounded-2xl border bg-card p-4 shadow-xs">
          <div className="grid gap-4 sm:grid-cols-2">
            <NumberField
              label="Personal bots per member"
              hint="0 turns personal bots off"
              value={draft.maxPersonalBotsPerUser}
              min={0}
              max={20}
              error={errors.maxBots}
              onChange={(maxPersonalBotsPerUser) => setDraft((d) => ({ ...d, maxPersonalBotsPerUser }))}
              testId="policy-maxPersonalBotsPerUser"
            />
            <NumberField
              label="Daily reply limit, maximum"
              hint="Owners choose a limit up to this"
              value={draft.personalDailyLimitMax}
              min={1}
              max={MAX_DAILY_LIMIT}
              error={errors.dailyMax}
              onChange={(personalDailyLimitMax) => setDraft((d) => ({ ...d, personalDailyLimitMax }))}
              testId="policy-personalDailyLimitMax"
            />
          </div>

          <div className="grid gap-2.5 border-t pt-4" data-testid="policy-models">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <span className="block font-medium text-sm">Models for personal bots</span>
                <span className="block text-muted-foreground text-xs">
                  From the models allowed in Settings › Models
                </span>
              </span>
              <div
                className="inline-flex rounded-lg border bg-muted/40 p-0.5"
                role="radiogroup"
                aria-label="Models"
              >
                {[
                  { value: false, label: "Every model" },
                  { value: true, label: "Selected models" },
                ].map((o) => (
                  <button
                    key={o.label}
                    type="button"
                    role="radio"
                    aria-checked={restrictModels === o.value}
                    onClick={() => {
                      setRestrictModels(o.value);
                      setErrors((e) => ({ ...e, models: undefined }));
                    }}
                    className={cn(
                      "h-7 rounded-md px-2.5 font-medium text-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40",
                      restrictModels === o.value
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            {restrictModels ? (
              modelList.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-4 text-center text-muted-foreground text-xs">
                  No models are allowed yet. Add a provider in Settings › Models.
                </p>
              ) : (
                <ul className="grid gap-1.5 sm:grid-cols-2">
                  {modelList.map((m) => {
                    const key = `${m.provider}/${m.modelId}`;
                    const on = draft.personalAllowedModels.includes(key);
                    return (
                      <li key={key}>
                        {/* biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label */}
                        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border bg-background px-3 py-2">
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-[13px]">
                              {m.label || modelLabel(m.provider, m.modelId)}
                            </span>
                            <span className="block truncate font-mono text-[11px] text-muted-foreground">
                              {key}
                            </span>
                          </span>
                          <Switch
                            checked={on}
                            onCheckedChange={(v) => {
                              setErrors((e) => ({ ...e, models: undefined }));
                              setDraft((d) => ({
                                ...d,
                                personalAllowedModels: v
                                  ? [...d.personalAllowedModels, key]
                                  : d.personalAllowedModels.filter((x) => x !== key),
                              }));
                            }}
                            aria-label={`Allow ${m.label} for personal bots`}
                          />
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
            {errors.models ? (
              <p role="alert" className="text-[13px] text-destructive">
                {errors.models}
              </p>
            ) : null}
          </div>
        </div>
      </Section>

      <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t bg-background/90 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <span className="mr-auto text-muted-foreground text-xs" aria-live="polite">
          {dirty
            ? "Unsaved changes"
            : policy.updatedAt
              ? "All changes saved"
              : "Defaults: everything allowed"}
        </span>
        <Button variant="outline" onClick={reset} disabled={!dirty || save.isPending}>
          <RotateCcw /> Discard
        </Button>
        <Button
          onClick={submit}
          disabled={!dirty || limitsInvalid || save.isPending}
          data-testid="bot-policy-save"
        >
          {save.isPending ? <Spinner /> : <Save />}
          Save policy
        </Button>
      </div>
    </div>
  );
}

/**
 * 07.41-12 (R-02): "Members can add services from the public list", with the list's state line. Saved with the page's
 * Save like every other row. When the list is off for this installation the switch is disabled and the line says why.
 */
function PublicListRow({
  checked,
  list,
  onChange,
}: {
  checked: boolean;
  list: BotPolicyView["registryList"];
  onChange: (v: boolean) => void;
}) {
  const id = useId();
  const off = list.state === "off";
  const label = "Members can add services from the public list";
  return (
    <li
      data-testid="policy-public-list"
      className="flex min-h-11 items-center justify-between gap-4 px-4 py-3"
    >
      <span className="min-w-0">
        <span className="block font-medium text-sm">{label}</span>
        <span id={`${id}-hint`} className="block text-muted-foreground text-xs leading-snug">
          When off, members ask an admin instead.
        </span>
        <span
          id={`${id}-state`}
          className={cn(
            "mt-1 flex items-center gap-1.5 text-xs leading-snug",
            list.state === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {off ? <Lock className="size-3 shrink-0" aria-hidden /> : null}
          <span>
            {publicListLine(list)}
            {off ? ". The public list isn't available here." : null}
          </span>
        </span>
      </span>
      <Switch
        checked={checked}
        onCheckedChange={onChange}
        disabled={off}
        aria-label={label}
        aria-describedby={`${id}-hint ${id}-state`}
        data-testid="policy-member-registry-installs"
      />
    </li>
  );
}

function PolicySwitch({
  label,
  ariaLabel,
  checked,
  disabled,
  hint,
  onChange,
  testId,
}: {
  label: string;
  ariaLabel: string;
  checked: boolean;
  disabled?: boolean;
  hint?: string;
  onChange: (v: boolean) => void;
  testId: string;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label
    <label
      className={cn(
        "flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 sm:flex-col sm:justify-center sm:gap-1 sm:border-0 sm:p-0",
        disabled && "cursor-not-allowed",
      )}
      title={hint}
    >
      <span className="text-muted-foreground text-xs sm:sr-only">{label}</span>
      <Switch
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
      />
      {hint ? <span className="hidden text-[10.5px] text-muted-foreground sm:block">{hint}</span> : null}
    </label>
  );
}
