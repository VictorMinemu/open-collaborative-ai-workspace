"use client";

import type { AutomationDmDelivery, AutomationTargetOptions } from "@ocw/contracts";
import { Hash, MessageSquare, SquareKanban } from "lucide-react";
import { CategoryIcon } from "@/components/chat/board/column-header";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useTargetOptions } from "@/lib/automation-queries";
import { cn } from "@/lib/utils";

/** The editor's delivery target (channel, a board's column, the run-as person's DM; a thread kept from a proposal). */
export interface TargetValue {
  kind: "channel" | "board" | "dm" | "thread";
  conversationId: string;
  columnId: string;
  threadRootMessageId: string;
  /** The server's label of a stored target (`#sales`, `Thread in #sales`), shown until the options load. */
  label: string;
}

export const EMPTY_TARGET: TargetValue = {
  kind: "channel",
  conversationId: "",
  columnId: "",
  threadRootMessageId: "",
  label: "",
};

export type TargetErrors = Partial<Record<"conversation" | "column", string>>;

type Conversation = AutomationTargetOptions["conversations"][number];

/** "#sales · Scout isn't a member" / "· you can't post here": a disabled option keeps its reason in its text. */
export function conversationOptionLabel(c: Conversation, bot: string): string {
  const name = c.layout === "board" ? c.name : `#${c.name}`;
  if (c.disabledReason === "agent_not_member") return `${name} · ${bot} isn't a member`;
  if (c.disabledReason === "target_not_postable") return `${name} · you can't post here`;
  return name;
}

const KINDS = [
  { kind: "channel", label: "Channel", icon: Hash },
  { kind: "board", label: "Board", icon: SquareKanban },
  { kind: "dm", label: "Direct message", icon: MessageSquare },
] as const;

const TOUCH = "max-md:h-11";

/** Why Always the same chat is off with a model of its own (07.24 D-24, UI-SPEC § 8.3): each run needs its own chat. */
export const MODEL_FORCES_NEW_CHAT = "Not with a model of its own: each run needs its own chat.";

/** The kind and delivery cards share the 07.4 Transport markup (UI-SPEC § 9.5). */
const CARD =
  "flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors max-md:min-h-11";
const CARD_SELECTED = "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30";
const CARD_OFF = "cursor-not-allowed opacity-60";
const CARD_FOCUS = "has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40";

/**
 * Deliver to (07.6-15, D-07, R2, UI-SPEC Surface 2): Channel · Board · Direct message as radio cards (the 07.4
 * Transport markup). Channels and boards come from the API's target options for the chosen bot, where an option the
 * bot or the person cannot use stays listed, disabled, with its reason in its text. A personal agent delivers only to the
 * person's chats with it, so Channel and Board are disabled and say why, and its "Agent chats" card asks where each run
 * goes (07.23 D-03, D-15, UI-SPEC § 9.5): a new chat titled after the automation, or always the first chat. The choice
 * is offered only when the editor passes `dmDelivery` and `onDmDeliveryChange` (a bot turn, not a digest). 07.24
 * (D-24, UI-SPEC § 8.3): a model of its own passes `forcedNewChat`, its reason: A new chat each run is then the choice
 * and Always the same chat is disabled with that reason.
 */
export function TargetPicker({
  agent,
  value,
  onChange,
  errors,
  disabled,
  automationName = "",
  dmDelivery,
  onDmDeliveryChange,
  forcedNewChat = null,
}: {
  agent: { id: string; displayName: string; personal: boolean } | null;
  value: TargetValue;
  onChange: (next: TargetValue) => void;
  errors: TargetErrors;
  disabled?: boolean;
  /** The automation's name as typed, for the "A new chat each run" hint. */
  automationName?: string;
  dmDelivery?: AutomationDmDelivery;
  onDmDeliveryChange?: (next: AutomationDmDelivery) => void;
  /** Why only a new chat each run is possible (a model of its own, D-24); null = the person's choice. */
  forcedNewChat?: string | null | undefined;
}) {
  const options = useTargetOptions(disabled ? null : (agent?.id ?? null));
  const bot = agent?.displayName ?? "The bot";
  const all = options.data?.conversations ?? [];
  const channels = all.filter((c) => c.layout === "text");
  const boards = all.filter((c) => c.layout === "board");
  const selectedKind = value.kind === "thread" ? "channel" : value.kind;
  const board = boards.find((b) => b.conversationId === value.conversationId) ?? null;
  const column = board?.columns.find((c) => c.id === value.columnId) ?? null;
  const loading = !disabled && !!agent && options.isPending;
  const id = (k: string) => `automation-target-${k}`;

  const pick = (kind: TargetValue["kind"]) => {
    if (kind === selectedKind) return;
    onChange({ ...EMPTY_TARGET, kind });
  };

  /** The stored target while the options load (or for a read-only viewer, who gets no options). */
  const storedLabel = value.label || null;

  return (
    <div className="grid gap-4" data-testid="target-picker">
      <fieldset className="grid gap-2">
        <legend className="sr-only">Deliver to</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {KINDS.map((k) => {
            const selected = selectedKind === k.kind;
            const personal = !!agent?.personal;
            const personalBlocked = personal && k.kind !== "dm";
            const off = disabled || personalBlocked;
            const Icon = k.icon;
            return (
              <label
                key={k.kind}
                data-testid={`target-kind-${k.kind}`}
                className={cn(
                  CARD,
                  "sm:flex-col sm:gap-1",
                  selected && CARD_SELECTED,
                  off && CARD_OFF,
                  CARD_FOCUS,
                )}
              >
                <input
                  type="radio"
                  name="automation-target-kind"
                  value={k.kind}
                  checked={selected}
                  disabled={off}
                  onChange={() => pick(k.kind)}
                  className="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only"
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 font-medium text-[13px]">
                    <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                    {personal && k.kind === "dm" ? "Agent chats" : k.label}
                  </span>
                  {personalBlocked ? (
                    <span className="block text-[11.5px] text-muted-foreground leading-snug">
                      Personal agents deliver only to their chats.
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {selectedKind === "channel" ? (
        <FormField
          id={id("channel")}
          label="Channel"
          hint={
            value.kind === "thread"
              ? `Each run replies in a thread of ${storedLabel?.replace(/^Thread in /, "") ?? "the channel"}; ${bot} answers in it.`
              : `Each run starts a thread; ${bot} answers in it.`
          }
          error={errors.conversation}
        >
          <ConversationSelect
            id={id("channel")}
            testId="target-channel"
            list={channels}
            bot={bot}
            value={value.conversationId}
            placeholder={loading ? "Loading channels…" : (storedLabel ?? "Pick a channel")}
            loading={loading}
            disabled={disabled || !agent}
            error={errors.conversation}
            onChange={(conversationId) =>
              onChange({ ...EMPTY_TARGET, kind: "channel", conversationId, label: "" })
            }
          />
        </FormField>
      ) : null}

      {selectedKind === "board" ? (
        <>
          <FormField id={id("board")} label="Board" error={errors.conversation}>
            <ConversationSelect
              id={id("board")}
              testId="target-board"
              list={boards}
              bot={bot}
              value={value.conversationId}
              placeholder={loading ? "Loading boards…" : (storedLabel?.split(" · ")[0] ?? "Pick a board")}
              loading={loading}
              disabled={disabled || !agent}
              error={errors.conversation}
              onChange={(conversationId) => {
                const b = boards.find((x) => x.conversationId === conversationId);
                onChange({
                  ...EMPTY_TARGET,
                  kind: "board",
                  conversationId,
                  columnId: b?.columns[0]?.id ?? "",
                });
              }}
            />
          </FormField>
          <FormField
            id={id("column")}
            label="Column"
            hint={
              column ? `Each run adds a card to ${column.name}; ${bot} answers in its thread.` : undefined
            }
            error={errors.column}
          >
            <Select
              items={(board?.columns ?? []).map((c) => ({ value: c.id, label: c.name }))}
              value={value.columnId || null}
              onValueChange={(v) => v && onChange({ ...value, columnId: String(v), label: "" })}
              disabled={disabled || !board}
            >
              <SelectTrigger
                id={id("column")}
                data-testid="target-column"
                placeholder={storedLabel?.split(" · ")[1] ?? "Pick a column"}
                aria-invalid={!!errors.column}
                aria-describedby={describedBy(id("column"), errors.column)}
                className={TOUCH}
              />
              <SelectContent>
                {(board?.columns ?? []).map((c) => (
                  <SelectItem key={c.id} value={c.id} className="max-md:min-h-11">
                    <span className="flex items-center gap-2">
                      <CategoryIcon category={c.category} decorative />
                      {c.name}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
        </>
      ) : null}

      {selectedKind === "dm" && agent?.personal && dmDelivery && onDmDeliveryChange ? (
        <DmDeliveryChoice
          agent={bot}
          automationName={automationName}
          value={dmDelivery}
          onChange={onDmDeliveryChange}
          disabled={disabled}
          forcedNewChat={forcedNewChat}
        />
      ) : selectedKind === "dm" ? (
        <p className="text-[13px] text-muted-foreground" data-testid="target-dm">
          Delivered in your direct messages with {bot}.
        </p>
      ) : null}
    </div>
  );
}

/** "Where each run goes" for a personal agent (UI-SPEC § 9.5): native radios in the kind-card markup. */
function DmDeliveryChoice({
  agent,
  automationName,
  value,
  onChange,
  disabled,
  forcedNewChat,
}: {
  agent: string;
  automationName: string;
  value: AutomationDmDelivery;
  onChange: (next: AutomationDmDelivery) => void;
  disabled?: boolean;
  forcedNewChat: string | null;
}) {
  const name = automationName.trim();
  const options: { value: AutomationDmDelivery; label: string; hint: string }[] = [
    {
      value: "new_chat",
      label: "A new chat each run",
      hint: name
        ? `Each run opens its own chat in My Alter, titled «${name}».`
        : "Each run opens its own chat in My Alter, titled with this automation's name.",
    },
    {
      value: "same",
      label: "Always the same chat",
      hint: `Every run goes to your first chat with ${agent}.`,
    },
  ];
  return (
    <fieldset className="grid gap-2" data-testid="target-dm-delivery">
      <legend className="mb-2 font-medium text-[13px]">Where each run goes</legend>
      {options.map((o) => {
        const selected = forcedNewChat ? o.value === "new_chat" : value === o.value;
        // A disabled option's reason replaces its hint, so it is read with the option.
        const blocked = !!forcedNewChat && o.value === "same";
        const off = disabled || blocked;
        const hintId = `automation-dm-delivery-${o.value}-hint`;
        return (
          <label
            key={o.value}
            data-value={o.value}
            className={cn(CARD, selected && CARD_SELECTED, off && CARD_OFF, CARD_FOCUS)}
          >
            <input
              type="radio"
              name="automation-dm-delivery"
              value={o.value}
              checked={selected}
              disabled={off}
              onChange={() => onChange(o.value)}
              aria-describedby={hintId}
              className="mt-0.5 size-4 shrink-0 accent-primary"
            />
            <span className="min-w-0">
              <span className="block font-medium text-[13px]">{o.label}</span>
              <span id={hintId} className="block text-[12px] text-muted-foreground leading-snug">
                {blocked ? forcedNewChat : o.hint}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function ConversationSelect({
  id,
  testId,
  list,
  bot,
  value,
  placeholder,
  loading,
  disabled,
  error,
  onChange,
}: {
  id: string;
  testId: string;
  list: Conversation[];
  bot: string;
  value: string;
  placeholder: string;
  loading: boolean;
  disabled: boolean;
  error: string | undefined;
  onChange: (conversationId: string) => void;
}) {
  return (
    <div className="relative">
      <Select
        items={list.map((c) => ({ value: c.conversationId, label: conversationOptionLabel(c, bot) }))}
        value={list.some((c) => c.conversationId === value) ? value : null}
        onValueChange={(v) => v && onChange(String(v))}
        disabled={disabled || loading}
      >
        <SelectTrigger
          id={id}
          data-testid={testId}
          placeholder={placeholder}
          aria-invalid={!!error}
          aria-describedby={describedBy(id, error)}
          className={TOUCH}
        />
        <SelectContent>
          {list.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground text-sm">Nothing here yet</p>
          ) : (
            list.map((c) => (
              <SelectItem
                key={c.conversationId}
                value={c.conversationId}
                disabled={c.disabledReason !== null}
                data-testid={`${testId}-option`}
                className="max-md:min-h-11"
              >
                {conversationOptionLabel(c, bot)}
              </SelectItem>
            ))
          )}
        </SelectContent>
      </Select>
      {loading ? <Spinner className="absolute top-1/2 right-9 size-3.5 -translate-y-1/2" /> : null}
    </div>
  );
}
