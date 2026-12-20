"use client";
import { MessagingDisconnected } from "@ocw/contracts";
import { Link2Off, ShieldAlert } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import { accountPath, actionClass, Failure, rowClass, useAction } from "./private";
export function remoteAdvice(
  provider: "whatsapp" | "telegram",
  result: "not_requested" | "revoked" | "unconfirmed",
) {
  if (provider === "telegram")
    return "The local token was removed. Revoke the token with BotFather to stop access elsewhere.";
  if (result === "revoked") return "WhatsApp confirmed removal of this linked device.";
  if (result === "unconfirmed")
    return "Remote removal could not be confirmed. Remove this linked device in WhatsApp.";
  return "Disconnected locally. The linked device can be reconnected.";
}
export function Disconnect({ account, refresh }: EditorProps) {
  const [confirm, setConfirm] = useState<{ revoke: boolean; revision: number } | null>(null),
    [message, setMessage] = useState("");
  const action = useAction(),
    cancel = useRef<HTMLButtonElement>(null);
  const active = ["connected", "syncing", "pairing"].includes(account.status);
  const reopen =
    account.canReconnect ||
    (account.provider === "telegram" && account.verifiedAt && account.status !== "disconnected");
  return (
    <>
      <div className={rowClass}>
        {active && (
          <Button
            className={actionClass}
            variant="outline"
            onClick={() => setConfirm({ revoke: false, revision: account.revision })}
          >
            <Link2Off />
            Disconnect
          </Button>
        )}
        {(active || reopen) && (
          <Button
            className={actionClass}
            variant="outline"
            onClick={() => setConfirm({ revoke: true, revision: account.revision })}
          >
            <ShieldAlert />
            Revoke access
          </Button>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      <Dialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open && !action.busy) setConfirm(null);
        }}
      >
        <DialogContent initialFocus={cancel} showClose={false}>
          <DialogTitle>
            {confirm?.revoke ? "Revoke access" : "Disconnect"} · {account.label} {account.masked}
          </DialogTitle>
          <DialogDescription>
            Pending replies will be cancelled. An attempted reply may still arrive.{" "}
            {confirm?.revoke || account.provider === "telegram"
              ? "Removing the local credentials cannot be undone."
              : "The saved device session can be reconnected."}
          </DialogDescription>
          {action.issue && (
            <Failure
              issue={action.issue}
              retry={() => {
                setConfirm(null);
                refresh();
              }}
            />
          )}
          <DialogFooter>
            <Button
              ref={cancel}
              className={actionClass}
              disabled={action.busy}
              variant="outline"
              onClick={() => setConfirm(null)}
            >
              Cancel
            </Button>
            <Button
              className={actionClass}
              variant={confirm?.revoke ? "destructive" : "default"}
              disabled={action.busy || !confirm || confirm.revision !== account.revision}
              onClick={() => {
                if (!confirm) return;
                void action.run(
                  (signal) =>
                    api.post(`${accountPath(account.id)}/disconnect`, {
                      schema: MessagingDisconnected,
                      signal,
                      body: { expectedRevision: confirm.revision, revoke: confirm.revoke },
                    }),
                  (v) => {
                    setMessage(remoteAdvice(account.provider, v.remote));
                    setConfirm(null);
                    refresh();
                  },
                );
              }}
            >
              {confirm?.revoke ? "Revoke access" : "Disconnect"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
