"use client";
import { MessagingAccount, MessagingChallenge, MessagingQrFrame } from "@ocw/contracts";
import { AlertTriangle, RefreshCw, ScanLine } from "lucide-react";
import { QRCodeCanvas } from "qrcode.react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import { accountPath, actionClass, bodyClass, Failure, note, rowClass, useAction } from "./private";
export function RiskText() {
  return (
    <p>
      Baileys is an unofficial WhatsApp Web client. WhatsApp may disconnect or restrict this number. Link only
      a number you control.
    </p>
  );
}
export const usableFrame = (f: MessagingQrFrame, after: number, now = Date.now()) =>
  f.frame > after && Date.parse(f.expiresAt) > now;
export function LocalCode({ value }: { value: string }) {
  return (
    <div className="mx-auto w-full max-w-72 bg-white" aria-hidden="true">
      <QRCodeCanvas
        value={value}
        size={288}
        marginSize={4}
        level="M"
        style={{ display: "block", width: "100%", height: "auto" }}
      />
    </div>
  );
}
const help = new Map([
  ["logout", "The phone signed out. Link again from WhatsApp."],
  ["different_account", "This account belongs to a different number."],
  ["replaced", "Another connection replaced this device. Check Linked devices before reconnecting."],
  ["sync", "Pending updates could not be verified. Review the linked device before reconnecting."],
  ["auth", "Review the linked device and revoke this session before linking again."],
  ["lost", "The worker disconnected. Wait for it to stop before reconnecting."],
  ["unavailable", "The WhatsApp Web worker is unavailable."],
]);
type Pair = MessagingChallenge & { revision: number };
function cancelPair(id: string, c: Pair) {
  return api
    .post(`${accountPath(id)}/pair/cancel`, {
      body: { expectedRevision: c.revision, challengeId: c.challengeId, epoch: c.epoch, after: 0 },
      schema: MessagingAccount,
    })
    .catch(() => null);
}
export function shouldCancelPair(account: MessagingAccount, revision: number, pairingSeen: boolean) {
  return (
    revision !== account.revision ||
    (pairingSeen && (account.status === "attention" || account.status === "disconnected"))
  );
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
  const [frame, setFrame] = useState<MessagingQrFrame | null>(null);
  const confirmed = account.status === "syncing" || account.status === "connected";
  const complete = useRef(false);
  const pairingSeen = useRef(false);
  const ended = useRef(false);
  const leave = useCallback(
    (expired: boolean) => {
      if (ended.current) return;
      ended.current = true;
      setFrame(null);
      close(expired);
      if (!complete.current) void cancelPair(account.id, pair).then(refresh);
    },
    [close, account.id, pair, refresh],
  );
  useEffect(() => {
    if (confirmed) {
      complete.current = true;
      leave(false);
    } else if (account.status === "pairing" && pair.revision === account.revision) {
      pairingSeen.current = true;
    } else if (shouldCancelPair(account, pair.revision, pairingSeen.current)) leave(true);
  }, [confirmed, leave, account, pair.revision]);
  useEffect(() => {
    if (ended.current) return;
    const controller = new AbortController(),
      { signal } = controller;
    let poll: ReturnType<typeof setTimeout> | undefined,
      expire: ReturnType<typeof setTimeout> | undefined,
      after = 0;
    const hide = () => leave(true);
    const deadline = window.setTimeout(hide, Math.max(0, Date.parse(pair.expiresAt) - Date.now()));
    const read = async () => {
      if (document.hidden || signal.aborted || ended.current) return;
      try {
        const next = await api.post(`${accountPath(account.id)}/qr`, {
          body: { expectedRevision: pair.revision, epoch: pair.epoch, challengeId: pair.challengeId, after },
          schema: MessagingQrFrame.nullable(),
          signal,
        });
        if (signal.aborted || ended.current) return;
        if (next && usableFrame(next, after)) {
          clearTimeout(expire);
          after = next.frame;
          setFrame(next);
          expire = setTimeout(() => setFrame(null), Math.max(0, Date.parse(next.expiresAt) - Date.now()));
        }
        poll = setTimeout(read, 1000);
      } catch {
        if (!signal.aborted) hide();
      }
    };
    void read();
    window.addEventListener("blur", hide);
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      controller.abort();
      window.clearTimeout(deadline);
      clearTimeout(poll);
      clearTimeout(expire);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [account.id, pair, leave]);
  if (confirmed) return null;
  return (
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
        {frame && usableFrame(frame, 0) && <LocalCode key={frame.frame} value={frame.value} />}
        <DialogFooter>
          <Button variant="outline" className={actionClass} onClick={() => leave(false)}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
      if (active.current) void cancelPair(account.id, active.current);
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
