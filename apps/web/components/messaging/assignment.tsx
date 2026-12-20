"use client";
import { MessagingCommandResult, type MessagingThread, type MessagingTransfer } from "@ocw/contracts";
import { ArrowRightLeft, Bot, Hand, UserRoundCheck } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { actionClass, Failure, fieldClass, root, rowClass, selectClass, useAction } from "./private";

type Action = MessagingTransfer["action"];
const labels = {
  claim: "Claim",
  assign: "Assign",
  transfer: "Transfer",
  takeover: "Take over",
  release: "Release to bot",
};
export const confirmLabel = {
  claim: "Confirm claim",
  assign: "Confirm assignment",
  takeover: "Confirm takeover",
  transfer: "Confirm transfer",
  release: "Confirm release",
} satisfies Record<Action, string>;
const icons = { claim: Hand, assign: UserRoundCheck, transfer: ArrowRightLeft, takeover: Hand, release: Bot };
export function transferBody(
  thread: MessagingThread,
  action: Action,
  target?: string,
): MessagingTransfer | null {
  const base = { expectedRevision: thread.revision, commandId: crypto.randomUUID() };
  if (action === "claim" || action === "takeover")
    return (action === "claim" ? thread.canClaim : thread.canTakeOver) ? { ...base, action } : null;
  if (action === "release")
    return thread.canRelease && target && thread.profiles.some((p) => p.id === target)
      ? { ...base, action, profileId: target }
      : null;
  if (
    !thread.canAssign ||
    !target ||
    !thread.targets.some((user) => user.id === target) ||
    target === thread.assignee?.id ||
    !!thread.assignee !== (action === "transfer")
  )
    return null;
  return { ...base, action, userId: target };
}
function assignmentOptions(thread: MessagingThread) {
  const eligible = thread.targets.filter((user) => user.id !== thread.assignee?.id);
  const options: Action[] = [];
  if (thread.canClaim) options.push("claim");
  if (thread.canTakeOver) options.push("takeover");
  if (thread.canAssign && eligible.length) options.push(thread.assignee ? "transfer" : "assign");
  if (thread.canRelease && thread.profiles.length) options.push("release");
  return { eligible, options };
}
type Selection = { action: Action; revision: number };
export function currentConfirmation(thread: MessagingThread, choice: Selection) {
  return choice.revision === thread.revision && assignmentOptions(thread).options.includes(choice.action);
}
export function Assignment({ thread, refresh }: { thread: MessagingThread; refresh: () => void }) {
  const [choice, choose] = useState<Selection | null>(null);
  const [target, setTarget] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const submit = useAction();
  const { eligible, options } = assignmentOptions(thread);
  const current = !!choice && currentConfirmation(thread, choice);
  const selected = choice?.action;
  const choices =
    selected === "release"
      ? thread.profiles
      : selected === "assign" || selected === "transfer"
        ? eligible
        : null;
  const valid = current && (!choices || choices.some((row) => row.id === target));
  if (!options.length && !choice) return null;
  return (
    <div className={rowClass}>
      {options.map((action) => {
        const Icon = icons[action];
        return (
          <Button
            key={action}
            className={actionClass}
            variant={action === "claim" ? "default" : "outline"}
            onClick={() => {
              setTarget("");
              choose({ action, revision: thread.revision });
            }}
          >
            <Icon />
            {labels[action]}
          </Button>
        );
      })}
      <Dialog
        open={!!choice}
        onOpenChange={(open) => {
          if (!open && !submit.busy) choose(null);
        }}
      >
        <DialogContent initialFocus={cancel} showClose={false}>
          <DialogTitle>
            {selected && labels[selected]} · {thread.contact}
          </DialogTitle>
          <DialogDescription>
            {selected === "release"
              ? "The current person loses access. Only a new incoming message can start another automatic reply."
              : selected === "transfer"
                ? `${thread.assignee?.name ?? "The current assignee"} will lose access. Pending replies will be cancelled.`
                : selected === "assign"
                  ? "Only the selected person can read this conversation."
                  : "You will be the assignee. Automation pauses immediately. An attempted send may still arrive."}{" "}
            <span className="mt-1 block text-xs tabular-nums">Revision {choice?.revision}</span>
          </DialogDescription>
          {current && choices && (
            <label className={fieldClass}>
              {selected === "release" ? "Approved profile" : "Person"}
              <select className={selectClass} value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">{selected === "release" ? "Choose a profile" : "Choose a person"}</option>
                {choices.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(submit.issue || (choice && !current)) && (
            <Failure
              issue={submit.issue ?? "changed"}
              conflict="Already assigned or changed. Refresh the inbox."
              retry={() => {
                choose(null);
                refresh();
              }}
            />
          )}
          <DialogFooter>
            <Button
              className={actionClass}
              ref={cancel}
              variant="outline"
              disabled={submit.busy}
              onClick={() => choose(null)}
            >
              Cancel
            </Button>
            <Button
              className={actionClass}
              disabled={!valid || submit.busy}
              onClick={() => {
                if (!choice || !valid) return;
                const body = transferBody(thread, choice.action, target);
                if (!body) return;
                void submit.run(
                  (signal) =>
                    api.post(`${root}/threads/${thread.id}/transfer`, {
                      schema: MessagingCommandResult,
                      signal,
                      body,
                    }),
                  () => {
                    choose(null);
                    refresh();
                  },
                  refresh,
                );
              }}
            >
              {selected && confirmLabel[selected]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
