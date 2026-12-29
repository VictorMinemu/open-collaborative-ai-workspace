"use client";
import { type Automation, type ConnectLanguage, followUpEveryMinutes } from "@ocw/contracts";
import { Ellipsis, type LucideIcon, Pause, Play, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useMemo, useState } from "react";
import { toast } from "sonner";
import { agentChatPath, newAgentChatPath } from "@/components/agent/model";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { DeleteAutomationDialog } from "@/components/automations/automation-editor-sheet";
import { Failure, reasonFor } from "@/components/messaging/private";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAutomations, usePauseAutomation, useResumeAutomation } from "@/lib/automation-queries";
import { leavePrefill } from "@/lib/composer-prefill";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { fill, PERSONAL_WA_COPY } from "../personal-copy";
import { relativeTime } from "./chat-picker";

/**
 * Phase 34 (D-04, UI-SPEC § 5): the member's WhatsApp follow-ups ("seguimientos") on the WhatsApp page. A rule is
 * created only through Alter: the member says it in their own words and confirms Alter's `automation.create` card, so
 * this list never offers a form. It lists the agent's automations whose source is `personal_whatsapp`, pauses, resumes
 * and deletes them with the automations list's own hooks and dialog, and its empty state only prefills the agent DM's
 * composer (nothing is sent, W2). Rule text is the member's words but renders as untrusted text, clamped (W5).
 */

export type FollowUpRule = Pick<
  Automation,
  "id" | "name" | "instructions" | "status" | "agent" | "source" | "trigger" | "lastRun"
>;

/** This agent's follow-ups, in the list's order. */
export function followUpRules<T extends FollowUpRule>(automations: readonly T[], agentId: string): T[] {
  return automations.filter((a) => a.source === "personal_whatsapp" && a.agent.id === agentId);
}

const ruleText = (rule: Pick<FollowUpRule, "instructions" | "name">) => rule.instructions.trim() || rule.name;
const matched = (rule: FollowUpRule) =>
  rule.lastRun && (rule.lastRun.status === "delivered" || rule.lastRun.status === "answered")
    ? rule.lastRun
    : null;

/** Line 2 of a row: "Cada 10 min · Activo · Último: hace 2 h", "En pausa", or the disconnected pause. */
export function followUpMeta(
  rule: FollowUpRule,
  { language, disconnected, now }: { language: ConnectLanguage; disconnected: boolean; now: number },
): string {
  const c = PERSONAL_WA_COPY[language];
  if (disconnected) return c["followUps.pausedDisconnected"];
  if (rule.status !== "active") return c["followUps.paused"];
  const every = rule.trigger.schedule ? followUpEveryMinutes(rule.trigger.schedule.cron) : null;
  const parts = [...(every ? [fill(c["followUps.every"], { n: every })] : []), c["followUps.active"]];
  const last = matched(rule);
  if (last) parts.push(fill(c["followUps.last"], { relative: relativeTime(last.at, now, language) }));
  return parts.join(" · ");
}

export type FollowUpMenuId = "pause" | "resume" | "delete";
/**
 * The row menu: Pause while active, Resume while paused, Delete always. While WhatsApp is disconnected the rule is
 * paused by the source, so Resume shows disabled (it could not run).
 */
export function followUpMenu(
  rule: Pick<FollowUpRule, "status">,
  disconnected: boolean,
): { id: FollowUpMenuId; disabled: boolean }[] {
  const items: { id: FollowUpMenuId; disabled: boolean }[] = [];
  if (rule.status === "active") items.push({ id: "pause", disabled: false });
  if (rule.status !== "active" || disconnected) items.push({ id: "resume", disabled: disconnected });
  items.push({ id: "delete", disabled: false });
  return items;
}

/**
 * Opens the agent's DM with `text` waiting in its composer (W2: nothing is sent). Before the DM exists it opens the New
 * chat screen and leaves no text, so no other composer can pick it up.
 */
export function openAgentWithText({
  agent,
  viewer,
  text,
  push,
}: {
  agent: { id: string; dmId: string | null };
  viewer: string | null;
  text: string;
  push: (href: string) => void;
}) {
  if (!agent.dmId || !viewer) return push(newAgentChatPath(agent.id));
  leavePrefill({ viewer, conversationId: agent.dmId, text });
  push(agentChatPath(agent.id, agent.dmId));
}

const MENU: Record<
  FollowUpMenuId,
  { key: "followUps.pause" | "followUps.resume" | "followUps.delete"; icon: LucideIcon }
> = {
  pause: { key: "followUps.pause", icon: Pause },
  resume: { key: "followUps.resume", icon: Play },
  delete: { key: "followUps.delete", icon: Trash2 },
};

const excerpt = (text: string) => (text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text);

function RuleMenu({
  language,
  rule,
  disconnected,
  disabled,
  onSelect,
}: {
  language: ConnectLanguage;
  rule: FollowUpRule;
  disconnected: boolean;
  disabled: boolean;
  onSelect: (id: FollowUpMenuId) => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const [open, setOpen] = useState(false);
  const items = followUpMenu(rule, disconnected);
  const label = fill(c["followUps.options"], { rule: excerpt(ruleText(rule)) });
  return (
    <AiChatMenu
      title={excerpt(ruleText(rule))}
      open={open}
      onOpenChange={setOpen}
      testId="whatsapp-follow-up-menu-content"
      trigger={
        <button
          type="button"
          aria-label={label}
          data-testid="whatsapp-follow-up-menu"
          disabled={disabled}
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon" }),
            "shrink-0 text-muted-foreground data-popup-open:bg-accent max-lg:size-11",
          )}
        >
          <Ellipsis />
        </button>
      }
    >
      {items.map((item, i) => {
        const { key, icon: Icon } = MENU[item.id];
        return (
          <Fragment key={item.id}>
            {item.id === "delete" && i > 0 ? <AiChatMenuSeparator /> : null}
            <AiChatMenuItem
              icon={<Icon />}
              testId={`whatsapp-follow-up-${item.id}`}
              variant={item.id === "delete" ? "destructive" : "default"}
              disabled={item.disabled}
              onSelect={() => onSelect(item.id)}
            >
              {c[key]}
            </AiChatMenuItem>
          </Fragment>
        );
      })}
    </AiChatMenu>
  );
}

/** The list for a given state (no data hooks): heading, intro, rows or the empty state. */
export function WhatsAppFollowUpsView({
  language,
  rules,
  disconnected,
  disabled,
  now,
  onPause,
  onResume,
  onDelete,
  onCreate,
}: {
  language: ConnectLanguage;
  rules: readonly FollowUpRule[];
  disconnected: boolean;
  /** The organization turned the feature off: rules stay listed, nothing but Delete would make sense. */
  disabled: boolean;
  now: number;
  onPause: (rule: FollowUpRule) => void;
  onResume: (rule: FollowUpRule) => void;
  onDelete: (rule: FollowUpRule) => void;
  onCreate: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  return (
    <div className="grid min-w-0 gap-4" data-testid="whatsapp-follow-ups">
      <div className="grid gap-1">
        <h2 id="whatsapp-follow-ups-heading" className="font-semibold text-base">
          {c["followUps.heading"]}
        </h2>
        <p className="text-muted-foreground text-sm leading-5">{c["followUps.intro"]}</p>
      </div>
      {rules.length ? (
        <ul className="divide-y border-y" aria-labelledby="whatsapp-follow-ups-heading">
          {rules.map((rule) => {
            const paused = disconnected || rule.status !== "active";
            return (
              <li
                key={rule.id}
                data-testid="whatsapp-follow-up-row"
                data-status={paused ? "paused" : "active"}
                className="flex min-h-14 min-w-0 items-start gap-2 py-3"
              >
                <div className="grid min-w-0 flex-1 gap-1">
                  <UntrustedText text={ruleText(rule)} clampLines={2} className="text-sm leading-5" />
                  <p className="text-muted-foreground text-xs leading-4">
                    {followUpMeta(rule, { language, disconnected, now })}
                  </p>
                </div>
                <RuleMenu
                  language={language}
                  rule={rule}
                  disconnected={disconnected || disabled}
                  disabled={false}
                  onSelect={(id) =>
                    id === "pause" ? onPause(rule) : id === "resume" ? onResume(rule) : onDelete(rule)
                  }
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="grid gap-3 rounded-lg bg-muted/60 p-4">
          <div className="grid gap-1">
            <h3 className="font-semibold text-sm">{c["followUps.emptyHeading"]}</h3>
            <p className="text-muted-foreground text-sm leading-5">{c["followUps.emptyBody"]}</p>
          </div>
          <Button
            variant="outline"
            data-variant="outline"
            data-testid="whatsapp-follow-up-create"
            className="w-fit max-sm:w-full max-lg:h-11"
            disabled={disabled}
            onClick={onCreate}
          >
            {c["followUps.emptyCta"]}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * The follow-ups section of the WhatsApp page: the agent's `personal_whatsapp` rules from the automations list, with
 * its pause, resume and delete. `disconnected` pauses them by the source (no live link); `disabled` is the switch off.
 */
export function WhatsAppFollowUps({
  agent,
  language,
  disconnected,
  disabled = false,
  hideEmpty = false,
  className,
}: {
  agent: { id: string; dmId: string | null };
  language: ConnectLanguage;
  disconnected: boolean;
  disabled?: boolean;
  /** Not linked yet: the section shows only when rules are left over (paused), never the empty state's offer. */
  hideEmpty?: boolean;
  /** The page's section frame (`sectionClass`): drawn here, so a hidden list leaves no empty section behind. */
  className?: string;
}) {
  const c = PERSONAL_WA_COPY[language];
  const router = useRouter();
  const me = useMe({ enabled: false });
  const list = useAutomations("mine");
  const pause = usePauseAutomation();
  const resume = useResumeAutomation();
  const [deleting, setDeleting] = useState<Automation | null>(null);
  const [now] = useState(() => Date.now());
  const all = list.data?.automations;
  const rules = useMemo(() => followUpRules(all ?? [], agent.id), [all, agent.id]);
  if (list.isError)
    return (
      <section className={className}>
        <Failure issue={reasonFor(list.error)} retry={() => void list.refetch()} />
      </section>
    );
  if (!list.data)
    return (
      <section aria-busy="true" className={cn(className, "text-muted-foreground")}>
        <Spinner />
      </section>
    );
  if (hideEmpty && !rules.length) return null;
  return (
    <section className={className} aria-labelledby="whatsapp-follow-ups-heading">
      <WhatsAppFollowUpsView
        language={language}
        rules={rules}
        disconnected={disconnected}
        disabled={disabled}
        now={now}
        onPause={(rule) =>
          pause.mutate(rule.id, {
            onSuccess: () => toast(c["followUps.pausedToast"]),
            onError: (err) => toast.error(errorMessage(err)),
          })
        }
        onResume={(rule) =>
          resume.mutate(rule.id, {
            onSuccess: () => toast(c["followUps.resumedToast"]),
            onError: (err) => toast.error(errorMessage(err)),
          })
        }
        // After the menu has closed and returned focus to its button, so the dialog keeps the focus it moves.
        onDelete={(rule) =>
          requestAnimationFrame(() => setDeleting(all?.find((a) => a.id === rule.id) ?? null))
        }
        onCreate={() =>
          openAgentWithText({
            agent,
            viewer: me.data?.user.id ?? null,
            text: c["followUps.prefill"],
            push: router.push,
          })
        }
      />
      <DeleteAutomationDialog automation={deleting} onClose={() => setDeleting(null)} />
    </section>
  );
}
