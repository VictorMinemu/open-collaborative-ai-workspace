"use client";

import { hasChatSecret } from "@ocw/contracts";
import { PencilLine } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { type EmailDraft, revisionRequest } from "@/lib/email-revision";

export function ReviseEmail({
  draft,
  busy,
  onRevise,
}: {
  draft: EmailDraft;
  busy: boolean;
  onRevise: (text: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [reason, setReason] = useState("");
  const request = revisionRequest(subject, body, reason);
  const unsafe = hasChatSecret(request);
  const unchanged = subject === draft.subject && body === draft.body;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start max-lg:h-11"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        <PencilLine /> Revise email
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent className="sm:max-w-xl" showClose={!busy}>
          <DialogHeader>
            <DialogTitle>Revise email</DialogTitle>
            <DialogDescription>
              Decline the original and bring your changes back to the private chat. You decide when to send
              the instructions. No email will be sent here.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={id}>Subject</Label>
            <Input id={id} value={subject} disabled={busy} onChange={(e) => setSubject(e.target.value)} />
            <Label className="mt-2" htmlFor={`${id}-body`}>
              Email
            </Label>
            <Textarea
              id={`${id}-body`}
              className="min-h-40 max-h-[35dvh] field-sizing-fixed"
              rows={8}
              value={body}
              disabled={busy}
              onChange={(e) => setBody(e.target.value)}
            />
            <Label className="mt-2" htmlFor={`${id}-reason`}>
              Why did you change it? (optional)
            </Label>
            <Input
              id={`${id}-reason`}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
              placeholder="For example, keep the opening more direct"
            />
            {unsafe ? (
              <p role="alert" className="text-sm text-destructive">
                Remove sensitive values before continuing.
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={busy || unsafe || unchanged || !body.trim() || !subject.trim()}
              onClick={() => onRevise(request)}
            >
              Deny original and open chat
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
