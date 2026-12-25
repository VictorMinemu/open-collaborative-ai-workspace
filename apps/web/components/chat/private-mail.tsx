"use client";

import type { AgentCard, AgentCardApprovalLink } from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { EmailProviderIcon, emailAction } from "@/components/approvals/email-provider";
import { matchesPrivateReview } from "@/components/approvals/quorum-progress";
import { ReviseEmail } from "@/components/approvals/revise-email";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { approvalDetailOptions } from "@/lib/approval-queries";
import { decideCard, refreshCard } from "@/lib/card-queries";
import { emailDraft, leaveRevision } from "@/lib/email-revision";
import { cn } from "@/lib/utils";

const recipient = /^(to|recipient email|recipients)$/i;

export function privateMail(card: AgentCard, viewer: string | null, conversationId?: string) {
  const link = card.approval;
  const [tool, source] = card.fields;
  if (
    !conversationId ||
    !viewer ||
    !card.platformOwned ||
    link?.kind !== "tool.call" ||
    link.display !== "exact" ||
    link.browser ||
    link.requestedForUserId !== viewer ||
    tool?.label !== "Tool" ||
    source?.label !== "Source"
  )
    return null;
  const action = emailAction(tool.value);
  const provider = source.value.replace(/ · (MCP server|your account|this bot's fixed account)$/, "");
  if (!action || provider === source.value) return null;
  const fields = card.fields.slice(link.actionFields ?? 2);
  // A custom tool can use similar labels for unrelated arguments. Keep the fully labelled
  // view when there is no unambiguous subject, message and destination.
  if (
    fields.filter((f) => /^subject$/i.test(f.label)).length !== 1 ||
    fields.filter((f) => /^(body|text|message)$/i.test(f.label)).length !== 1 ||
    !fields.some((f) => recipient.test(f.label))
  )
    return null;
  const editable =
    link.status === "pending" &&
    !card.decision &&
    !link.privateReview &&
    card.viewerCan?.includes("decide") &&
    link.warnings.length === 0;
  return { action, provider, conversationId, viewer, editable };
}
export type MailPreview = NonNullable<ReturnType<typeof privateMail>>;

/** Display every exact field in server order, including copies, attachments, account and destination. */
export function MailFields({ fields, editing }: { fields: AgentCard["fields"]; editing?: boolean }) {
  return (
    <dl data-testid="mail-preview" className="flex min-w-0 flex-wrap items-start gap-x-6 gap-y-1">
      {fields.map((field, index) => {
        const subject = /^subject$/i.test(field.label);
        const body = /^(body|text|message)$/i.test(field.label);
        if (editing && (subject || body)) return null;
        const copy = /^(cc|bcc)$/i.test(field.label);
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: the server returns an ordered snapshot without field IDs.
            key={index}
            className={cn(
              "min-w-0 max-w-full",
              subject || body ? "grid basis-full" : "flex flex-wrap items-baseline gap-x-2",
              (copy || recipient.test(field.label) || field.value.includes("\n")) && "basis-full",
              subject && "mt-1.5",
              body && "my-1.5",
            )}
          >
            <dt
              className={
                subject || body
                  ? "sr-only"
                  : copy
                    ? "text-xs font-semibold"
                    : "text-xs text-muted-foreground wrap-anywhere"
              }
            >
              {field.label}
            </dt>
            <dd
              className={cn(
                "min-w-0 text-sm",
                subject && "text-[15px] font-semibold tracking-tight",
                body && "leading-relaxed",
              )}
            >
              <UntrustedText text={field.value} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function MailSource({ provider, source, tool }: { provider: string; source: string; tool: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <EmailProviderIcon name={provider} />
      <span className="min-w-0 wrap-anywhere" data-testid="agent-card-action-field-source">
        <UntrustedText text={source} />
      </span>
      <span
        className="min-w-0 font-mono text-[11px] wrap-anywhere"
        data-testid="agent-card-action-field-tool"
      >
        <UntrustedText text={tool} />
      </span>
    </div>
  );
}

/** Only load full arguments on an explicit edit. A card preview is never an editable source. */
export function PrivateMailEditor({
  mail,
  link,
  messageId,
  close,
  onDenied,
}: {
  mail: MailPreview;
  link: AgentCardApprovalLink;
  messageId: string;
  close: () => void;
  onDenied: () => void;
}) {
  const qc = useQueryClient();
  // Another open review may still have fresh cache data. Recheck access on every edit.
  const review = useQuery({ ...approvalDetailOptions(link.id), refetchOnMount: "always" });
  const [busy, setBusy] = useState(false);
  const detail = review.data;
  const draft =
    !review.isError &&
    review.isFetchedAfterMount &&
    matchesPrivateReview(link, detail) &&
    detail?.view?.type === "tool_call" &&
    detail.status === "pending" &&
    detail.viewerCan.includes("decide")
      ? emailDraft(detail.view, mail.viewer)
      : null;
  if (!draft || draft.conversationId !== mail.conversationId) {
    return (
      <div className="flex w-full items-center gap-2 text-sm">
        <p role="status" className="mr-auto">
          {review.isFetching
            ? "Checking draft…"
            : "Inline editing unavailable. Review the original request for details."}
        </p>
        <Button variant="ghost" size="sm" onClick={close}>
          Back
        </Button>
      </div>
    );
  }
  async function revise(text: string) {
    if (!draft || busy) return;
    setBusy(true);
    try {
      const result = await decideCard(qc, messageId, { outcome: "denied", actionHash: link.actionHash });
      if (
        result.decision?.outcome !== "denied" ||
        result.approval?.status !== "denied" ||
        result.approval.id !== link.id ||
        result.approval.actionHash !== link.actionHash
      ) {
        toast.error("Check the latest decision before making changes.");
        return;
      }
      leaveRevision(draft, text);
      onDenied();
      toast.success("Original declined. Insert your revision below to request a new draft.");
    } catch {
      void refreshCard(qc, messageId);
      toast.error("Couldn’t decline the original. Check its status before trying again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="w-full min-w-0">
      <ReviseEmail inChat draft={draft} busy={busy} editing onEditingChange={close} onRevise={revise} />
    </div>
  );
}
