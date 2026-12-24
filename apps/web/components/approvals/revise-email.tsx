"use client";

import { hasChatSecret } from "@ocw/contracts";
import { PencilLine } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { type EmailDraft, revisionRequest } from "@/lib/email-revision";

/** The parent hides the original decision controls while this editor is open.
 * Corrections are suggestions for a fresh request, never new values for the existing grant. */
export function ReviseEmail({
  draft,
  busy,
  editing,
  inChat = false,
  onEditingChange,
  onRevise,
}: {
  draft: EmailDraft;
  busy: boolean;
  editing: boolean;
  inChat?: boolean;
  onEditingChange: (editing: boolean) => void;
  onRevise: (text: string) => void;
}) {
  const id = useId();
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [requestText, setRequestText] = useState("");
  const editButton = useRef<HTMLButtonElement>(null);
  const email = useRef<HTMLTextAreaElement>(null);
  const restore = useRef(false);
  useEffect(() => {
    if (editing) email.current?.focus();
    else if (restore.current) editButton.current?.focus();
    restore.current = editing;
  }, [editing]);
  if (!editing)
    return (
      <Button
        ref={editButton}
        type="button"
        variant="ghost"
        size="sm"
        className="justify-self-start text-primary max-lg:h-11"
        disabled={busy}
        onClick={() => onEditingChange(true)}
      >
        <PencilLine /> Edit
      </Button>
    );
  const request = revisionRequest(subject, body, requestText);
  const unsafe = hasChatSecret(request);
  const unchanged = subject === draft.subject && body === draft.body && !requestText.trim();
  return (
    <div className="grid min-w-0 gap-2 border-t pt-3" role="group" aria-label="Edit email">
      <Label htmlFor={id}>Subject</Label>
      <Input
        className="max-md:text-base"
        id={id}
        value={subject}
        disabled={busy}
        onChange={(e) => setSubject(e.target.value)}
      />
      <Label className="mt-1.5" htmlFor={`${id}-body`}>
        Message
      </Label>
      <Textarea
        id={`${id}-body`}
        ref={email}
        className="max-md:text-base min-h-32 max-h-[38dvh] field-sizing-fixed leading-relaxed"
        rows={7}
        value={body}
        disabled={busy}
        onChange={(e) => setBody(e.target.value)}
      />
      <Label className="mt-1.5" htmlFor={`${id}-request`}>
        Ask for changes (optional)
      </Label>
      <Textarea
        id={`${id}-request`}
        className="max-md:text-base min-h-14 max-h-36"
        rows={2}
        value={requestText}
        disabled={busy}
        onChange={(e) => setRequestText(e.target.value)}
        placeholder="Make the opening more direct…"
      />
      {unsafe ? (
        <p role="alert" className="text-sm text-destructive">
          Remove sensitive values before continuing.
        </p>
      ) : null}
      <p id={`${id}-explain`} className="mt-1 text-xs text-muted-foreground leading-relaxed">
        This declines the original request. Send your changes in chat for a new draft to review. No email is
        sent here.
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          className="max-lg:h-11"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setSubject(draft.subject);
            setBody(draft.body);
            setRequestText("");
            onEditingChange(false);
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          className="h-auto min-h-9 whitespace-normal py-2 max-lg:min-h-11"
          aria-describedby={`${id}-explain`}
          disabled={busy || unsafe || unchanged || !body.trim() || !subject.trim()}
          onClick={() => onRevise(request)}
        >
          {busy ? "Declining…" : inChat ? "Decline and prepare revision" : "Deny original and open chat"}
        </Button>
      </div>
    </div>
  );
}
