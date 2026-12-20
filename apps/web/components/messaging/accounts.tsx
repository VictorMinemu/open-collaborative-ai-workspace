"use client";
import { MessagingAccount, MessagingAccountCreate } from "@ocw/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Link2Off,
  LoaderCircle,
  PauseCircle,
  ScanLine,
  Settings2,
} from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import {
  accountPath,
  actionClass,
  bodyClass,
  Failure,
  fieldClass,
  note,
  root,
  rowClass,
  selectClass,
  useAction,
} from "./private";
export type EditorProps = { account: MessagingAccount; refresh: () => void };
export const providers = { telegram: "Telegram", whatsapp: "WhatsApp Web" };
export const modes = { shared: "Shared inbox", public: "One public bot" };
const health = {
  setup: [Settings2, "Needs setup"],
  pairing: [ScanLine, "Pairing"],
  syncing: [LoaderCircle, "Catching up"],
  connected: [CheckCircle2, "Connected"],
  paused: [PauseCircle, "Paused"],
  attention: [AlertTriangle, "Needs attention"],
  disconnected: [Link2Off, "Disconnected"],
} as const;
export function AccountStatus({ account }: { account: MessagingAccount }) {
  const [Icon, label] = health[account.status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-sm ${account.status === "attention" ? "text-destructive" : ""}`}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      {label}
    </span>
  );
}
export function AccountCreator({ onSaved }: { onSaved: (id: string) => void }) {
  const action = useAction();
  return (
    <form
      className={bodyClass}
      onSubmit={(e) => {
        e.preventDefault();
        const result = MessagingAccountCreate.safeParse(Object.fromEntries(new FormData(e.currentTarget)));
        if (!result.success) return;
        void action.run(
          (signal) => api.post(`${root}/accounts`, { body: result.data, schema: MessagingAccount, signal }),
          (v) => onSaved(v.id),
        );
      }}
    >
      <h2 className="font-semibold text-base">Add account</h2>
      <label htmlFor="messaging-label" className={fieldClass}>
        Account label
        <Input
          id="messaging-label"
          className="min-h-11"
          name="label"
          maxLength={80}
          required
          pattern=".*\S.*"
          autoComplete="off"
          placeholder="Reception"
        />
      </label>
      <label className={fieldClass}>
        Provider
        <select name="provider" className={selectClass} required defaultValue="">
          <option disabled value="">
            Choose a provider
          </option>
          {Object.entries(providers).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className={fieldClass}>
        Mode
        <select name="mode" className={selectClass} required defaultValue="">
          <option disabled value="">
            Choose a mode
          </option>
          {Object.entries(modes).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className={note}>
        A shared inbox can route new conversations to different bots. One public bot answers for a single
        purpose. The account starts disabled.
      </p>
      {action.issue && <Failure issue={action.issue} />}
      <Button className={actionClass} type="submit" disabled={action.busy}>
        Create account
      </Button>
    </form>
  );
}
export function RetentionForm({ account, refresh }: EditorProps) {
  const [revision, setRevision] = useState(account.revision);
  const action = useAction();
  const [days, setDays] = useState(String(account.retentionDays ?? ""));
  const stale = revision !== account.revision;
  return (
    <form
      className={bodyClass}
      onSubmit={(e) => {
        e.preventDefault();
        if (stale || !days) return;
        void action.run(
          (signal) =>
            api.patch(accountPath(account.id), {
              body: { expectedRevision: revision, retentionDays: Number(days), acknowledgeExpiry: true },
              schema: MessagingAccount,
              signal,
            }),
          (changed) => {
            setRevision(changed.revision);
            refresh();
          },
        );
      }}
    >
      <div className={rowClass}>
        <Clock3 className="size-4" aria-hidden />
        <h3 className="font-semibold text-base">Message retention</h3>
      </div>
      <p className={note}>
        Keep private text for 1 to 30 days. An approved public bot can forward eligible text to its model.
        Expired text disappears from transcripts and cannot be forwarded. A keyed opt-out record remains to
        protect the contact.
      </p>
      <label className={fieldClass}>
        Keep messages for
        <select
          className={selectClass}
          value={days}
          required
          onChange={(e) => setDays(e.currentTarget.value)}
        >
          <option value="">Choose a duration</option>
          {Array.from({ length: 30 }, (_, n) => n + 1).map((days) => (
            <option key={days} value={days}>
              {days} {days === 1 ? "day" : "days"}
            </option>
          ))}
        </select>
      </label>
      <label className="flex min-h-11 items-center gap-2">
        <input className="size-4 shrink-0" type="checkbox" required />I understand how message expiry affects
        this account.
      </label>
      {(action.issue || stale) && (
        <Failure
          issue={action.issue ?? "changed"}
          retry={() => {
            setRevision(account.revision);
            setDays(String(account.retentionDays ?? ""));
            refresh();
          }}
        />
      )}
      <Button
        className={actionClass}
        type="submit"
        disabled={!days || action.busy || stale || Number(days) === account.retentionDays}
      >
        Save retention
      </Button>
    </form>
  );
}
