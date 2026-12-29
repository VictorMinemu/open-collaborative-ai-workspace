"use client";
import { MessagingAccount, MessagingChallenge } from "@ocw/contracts";
import { AlertTriangle, RefreshCw, ScanLine } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import { cancelPair, type PairChallenge, PairQr, type PairStatus } from "./pair-qr";
import { accountPath, actionClass, bodyClass, Failure, note, rowClass, useAction } from "./private";
export function RiskText() {
  return (
    <p>
      Baileys is an unofficial WhatsApp Web client. WhatsApp may disconnect or restrict this number. Link only
      a number you control.
    </p>
  );
}
export { LocalCode, usableFrame } from "./pair-qr";

const help = new Map([
  ["logout", "The phone signed out. Link again from WhatsApp."],
  ["different_account", "This account belongs to a different number."],
  ["replaced", "Another connection replaced this device. Check Linked devices before reconnecting."],
  ["sync", "Pending updates could not be verified. Review the linked device before reconnecting."],
  ["auth", "Review the linked device and revoke this session before linking again."],
  ["lost", "The worker disconnected. Wait for it to stop before reconnecting."],
  ["unavailable", "The WhatsApp Web worker is unavailable."],
]);
type Pair = PairChallenge;
export function shouldCancelPair(account: MessagingAccount, revision: number, pairingSeen: boolean) {
  return (
    revision !== account.revision ||
    (pairingSeen && (account.status === "attention" || account.status === "disconnected"))
  );
}
/** The org account's state for an open pair, in `PairQr`'s terms (the same rules `shouldCancelPair` states). */
export function orgPairStatus(account: MessagingAccount, revision: number): PairStatus {
  if (account.status === "syncing" || account.status === "connected") return "linked";
  if (account.status === "pairing" && revision === account.revision) return "pairing";
  if (shouldCancelPair(account, revision, false)) return "stale";
  if (shouldCancelPair(account, revision, true)) return "lost";
  return "waiting";
}
function CodeDialog({
  account,
  pair,
  close,
  refresh,
}: {
  account: MessagingAccount;
  pair: Pair;
  close: (expired: boolean) => void;
  refresh: () => void;
}) {
  return (
    <PairQr
      basePath={accountPath(account.id)}
      pair={pair}
      status={orgPairStatus(account, pair.revision)}
      onEnd={close}
      onCancelled={refresh}
    >
      {({ frame, code, leave }) => (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) leave(false);
          }}
        >
          <DialogContent>
            <DialogTitle>Link number</DialogTitle>
            <DialogDescription>
              On your signed-in phone, choose WhatsApp → Linked devices → Link a device. Scan the code on this
              second screen.
            </DialogDescription>
            <p role="status">
              {frame ? "A fresh code is ready. It expires shortly." : "Waiting for a fresh code…"}
            </p>
            {code}
            <DialogFooter>
              <Button variant="outline" className={actionClass} onClick={() => leave(false)}>
                Cancel
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </PairQr>
  );
}
export function WhatsAppPairing({ account, refresh }: EditorProps) {
  const action = useAction();
  const [ack, setAck] = useState(false),
    [pair, setPair] = useState<Pair | null>(null),
    [expired, setExpired] = useState(false);
  const active = useRef<Pair | null>(null);
  const close = useCallback((stale: boolean) => {
    active.current = null;
    setAck(false);
    setPair(null);
    setExpired(stale);
  }, []);
  useEffect(
    () => () => {
      if (active.current) void cancelPair(accountPath(account.id), active.current);
    },
    [account.id],
  );
  const start = () => {
    if (!ack) return;
    const expectedRevision = account.revision;
    void action.run(
      (signal) =>
        api.post(`${accountPath(account.id)}/pair`, {
          schema: MessagingChallenge,
          signal,
          body: { expectedRevision, acknowledgeRisk: true },
        }),
      (v) => {
        active.current = { ...v, revision: expectedRevision };
        setPair(active.current);
        setExpired(false);
        refresh();
      },
    );
  };
  return (
    <div className={bodyClass}>
      {account.reason && (
        <p className={rowClass} role="status">
          <AlertTriangle size={16} aria-hidden />
          {help.get(account.reason) ?? "Check the phone and its Linked devices."}
        </p>
      )}
      {pair ? (
        <CodeDialog account={account} pair={pair} close={close} refresh={refresh} />
      ) : account.canReconnect ? (
        <>
          <p className={note}>Resume the saved session for this same number. Revoke access to link again.</p>
          <Button
            variant="outline"
            className={actionClass}
            disabled={action.busy}
            onClick={() =>
              void action.run(
                (signal) =>
                  api.post(`${accountPath(account.id)}/reconnect`, {
                    signal,
                    schema: MessagingAccount,
                    body: { expectedRevision: account.revision },
                  }),
                refresh,
              )
            }
          >
            <RefreshCw />
            Reconnect
          </Button>
        </>
      ) : account.status === "pairing" ? (
        <p role="status">
          This code is no longer available. Finish the pending link or disconnect to request a new code.
        </p>
      ) : account.status === "syncing" ? (
        <p role="status">Catching up on messages. Replies stay paused until this finishes.</p>
      ) : account.status === "connected" ? (
        <p className={note}>
          The linked device is connected. You can remove it in WhatsApp under Linked devices.
        </p>
      ) : (
        <>
          <RiskText />
          {expired && <p role="status">This code is no longer available.</p>}
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              className="size-4 shrink-0"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
            />
            I control this number and accept the risk.
          </label>
          <Button className={actionClass} disabled={!ack || action.busy} onClick={start}>
            <ScanLine />
            {expired ? "Request new code" : account.verifiedAt ? "Link again" : "Link number"}
          </Button>
        </>
      )}
      {action.issue && <Failure issue={action.issue} retry={refresh} />}
    </div>
  );
}
