"use client";
import { MessagingAccount, type MessagingAccounts, type MessagingAclEntry } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import { accountPath, actionClass, bodyClass, Failure, note, rowClass, useAction } from "./private";

type People = MessagingAccounts["members"];
type Flag = Exclude<keyof MessagingAclEntry, "userId">;
export function changeAccess(acl: MessagingAclEntry[], userId: string, role: Flag, checked: boolean) {
  const existing = acl.find((entry) => entry.userId === userId) ?? {
    userId,
    operator: false,
    dispatcher: false,
    inbox: false,
  };
  const next = { ...existing, [role]: checked };
  return [
    ...acl.filter((entry) => entry.userId !== userId),
    ...(next.operator || next.dispatcher || next.inbox ? [next] : []),
  ];
}
export function validAccess(acl: MessagingAclEntry[], members: People) {
  return (
    acl.some((e) => e.operator) &&
    acl.length <= 200 &&
    acl.every((e) =>
      members.some(
        (m) =>
          m.id === e.userId &&
          (!e.operator || m.manage) &&
          (!e.dispatcher || m.assign) &&
          (!e.inbox || m.read),
      ),
    )
  );
}
export function AccountAccess({ account, members, refresh }: EditorProps & { members: People }) {
  const [draft, setDraft] = useState({ revision: account.revision, acl: account.acl });
  const [edited, setEdited] = useState(false);
  const action = useAction(),
    stale = edited && draft.revision !== account.revision;
  const acl = edited ? draft.acl : account.acl;
  const valid = validAccess(acl, members);
  return (
    <form
      className={bodyClass}
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || stale || !edited) return;
        void action.run(
          (signal) =>
            api.patch(accountPath(account.id), {
              body: { expectedRevision: draft.revision, acl },
              schema: MessagingAccount,
              signal,
            }),
          () => {
            setEdited(false);
            refresh();
          },
        );
      }}
    >
      <p className={note}>
        Operators manage the connection. Dispatchers assign masked conversations. Inbox members can read their
        assigned conversations. Replying also requires a separate reply grant.
      </p>
      {members.map((m) => {
        const current = acl.find((entry) => entry.userId === m.id);
        const options = [
          ["operator", "Operator", m.manage],
          ["dispatcher", "Dispatcher", m.assign],
          ["inbox", m.reply ? "Inbox and reply" : "Inbox read only", m.read],
        ] as const;
        if (!current && !options.some(([, , allowed]) => allowed)) return null;
        return (
          <fieldset key={m.id} className="min-w-0 border-b">
            <legend className="break-words font-medium">{m.name}</legend>
            <div className={rowClass}>
              {options.map(([flag, label, eligible]) => (
                <label
                  key={flag}
                  className="mr-2 flex min-h-11 items-center gap-2 has-disabled:text-muted-foreground"
                >
                  <input
                    className="size-4"
                    type="checkbox"
                    disabled={action.busy || (!eligible && !current?.[flag])}
                    checked={!!current?.[flag]}
                    onChange={(e) => {
                      setDraft({
                        revision: edited ? draft.revision : account.revision,
                        acl: changeAccess(acl, m.id, flag, e.target.checked),
                      });
                      setEdited(true);
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        );
      })}
      {!valid && (
        <p role="alert">Keep at least one eligible operator and remove inactive or ineligible grants.</p>
      )}
      <p className={note}>
        Saving access pauses this connection and cancels pending work. Reconnect when you have reviewed the
        changes.
      </p>
      {(action.issue || stale) && (
        <Failure
          issue={action.issue ?? "changed"}
          retry={() => {
            setEdited(false);
            refresh();
          }}
        />
      )}
      <Button
        type="submit"
        variant="outline"
        className={actionClass}
        disabled={action.busy || !valid || stale || !edited}
      >
        Save access
      </Button>
    </form>
  );
}
