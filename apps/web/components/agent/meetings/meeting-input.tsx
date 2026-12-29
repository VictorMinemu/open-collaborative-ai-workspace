"use client";
import {
  type MeetingAccount,
  MeetingAccounts,
  type MeetingRecording,
  MeetingRecordingPage,
  type MeetingSource,
  type ModelRef,
  modelRefKey,
  type RecordingSelection,
} from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAiModels } from "@/lib/ai-chat-queries";
import { api } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { action, field, lost, meetings, useMeetingRequest } from "./meeting-request";

export const sourceOf = ({ serverId, account, version }: MeetingAccount): MeetingSource => ({
  serverId,
  account,
  version,
});
export function recordingStatus(status: MeetingRecording["status"]) {
  return {
    ready: "Transcript ready",
    not_transcribed: "No generated transcript",
    processing: "Still processing",
    partial: "Incomplete transcript",
    empty: "Empty transcript",
    too_large: "Transcript too large",
    unreadable: "Recording unavailable",
  }[status];
}
function accountStatus(status: MeetingAccount["status"]) {
  return {
    connected: "Connected",
    needs_reconnect: "Reconnect",
    unsupported: "Unavailable",
    approval_required: "Needs approval",
  }[status];
}
export function MeetingAccountPicker({
  kind,
  account,
  onSelect,
  disabled = false,
}: {
  kind: "calendar" | "recordings";
  account: MeetingAccount | null;
  onSelect: (account: MeetingAccount | null) => void;
  disabled?: boolean;
}) {
  const [options, setOptions] = useState<MeetingAccount[] | null>(null);
  const { busy, error, run } = useMeetingRequest();
  const load = () =>
    void run(
      async (signal) => {
        const result = await api.get(meetings + "/sources", { signal, schema: MeetingAccounts });
        signal.throwIfAborted();
        setOptions(result.accounts);
      },
      () => setOptions([]),
    );
  // Reload only on mount or by an explicit request. Never select a default account.
  useEffect(() => {
    void run(
      async (signal) => {
        const { accounts } = await api.get(meetings + "/sources", { signal, schema: MeetingAccounts });
        signal.throwIfAborted();
        setOptions(accounts);
      },
      () => setOptions([]),
    );
  }, [run]);
  return (
    <div className="grid min-w-0 gap-2">
      <label className="grid min-w-0 gap-1 font-medium text-sm">
        {kind === "calendar" ? "Calendar account" : "Recording account"}
        <select
          className={field}
          value={account?.account ?? ""}
          disabled={busy || disabled || !options?.length}
          onChange={(e) => onSelect(options?.find((a) => a.account === e.target.value) ?? null)}
        >
          <option value="">{busy ? "Checking accounts…" : "Choose an account"}</option>
          {options?.map((a) => (
            <option value={a.account} key={a.account} disabled={!a[kind] || a.status !== "connected"}>
              {a.serverName} · {a.label} · {a[kind] ? accountStatus(a.status) : "Unavailable"}
            </option>
          ))}
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
      {options && !options.some((a) => a[kind] && a.status === "connected") && (
        <p className="text-muted-foreground text-sm">
          Connect an account in Settings{kind === "recordings" ? " or choose an audio file" : ""}.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Link
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
          href="/settings/connections"
        >
          {options?.some((a) => a.status === "needs_reconnect") ? "Reconnect" : "Manage accounts"}
        </Link>
        <Button
          variant="ghost"
          className={action}
          disabled={busy || disabled}
          onClick={() => {
            onSelect(null);
            load();
          }}
        >
          Refresh accounts
        </Button>
      </div>
    </div>
  );
}

export function RecordingPicker({
  items,
  onSelect,
  busy,
}: {
  items: MeetingRecording[];
  onSelect: (item: MeetingRecording) => void;
  busy: boolean;
}) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const matches = items.filter((r) => r.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return (
    <section className="grid min-w-0 gap-3">
      <label htmlFor={searchId} className="grid gap-1 font-medium text-sm">
        Search recordings
        <Input
          id={searchId}
          className="min-h-11"
          type="search"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {!matches.length && (
        <p className="text-muted-foreground">No recordings match. Check the account or upload audio.</p>
      )}
      <ul className="min-w-0 divide-y">
        {matches.map((item) => (
          <li key={item.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
              <p className="font-medium">{item.title}</p>
              <p className="text-muted-foreground text-sm">
                {dateTimeText(new Date(item.recordedAt))} · {recordingStatus(item.status)}
              </p>
            </div>
            {item.status === "ready" && (
              <Button className={action} variant="outline" disabled={busy} onClick={() => onSelect(item)}>
                Select recording
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RecordingInput({
  onSelect,
}: {
  onSelect: (item: RecordingSelection, title: string) => void;
}) {
  const [account, setAccount] = useState<MeetingAccount | null>(null);
  const [items, setItems] = useState<MeetingRecording[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const { busy, run, error, cancel } = useMeetingRequest();
  const load = (current: MeetingAccount, cursor?: string) =>
    void run(
      async (signal) => {
        const page = await api.post(meetings + "/recordings", {
          schema: MeetingRecordingPage,
          signal,
          body: { ...sourceOf(current), cursor },
        });
        signal.throwIfAborted();
        setItems((before) => (cursor ? [...(before ?? []), ...page.items] : page.items));
        setNext(page.next);
      },
      (err) => {
        setItems(null);
        setNext(null);
        if (lost(err)) setAccount(null);
      },
    );
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-muted-foreground text-sm">
        Choose a recording with a completed transcript. No transcription will start in Plaud.
      </p>
      <MeetingAccountPicker
        kind="recordings"
        account={account}
        onSelect={(value) => {
          cancel();
          setItems(null);
          setNext(null);
          setAccount(value);
          if (value) load(value);
        }}
      />
      {busy && <p>Loading recordings…</p>}
      {error && <p role="alert">{error}</p>}
      {account && items && (
        <RecordingPicker
          key={account.account}
          items={items}
          busy={busy}
          onSelect={(item) =>
            onSelect(
              { ...sourceOf(account), id: item.id, revision: item.revision },
              `${item.title} · ${account.serverName} · ${account.label}`,
            )
          }
        />
      )}
      {account && next && (
        <Button className={action} variant="outline" disabled={busy} onClick={() => load(account, next)}>
          More recordings
        </Button>
      )}
    </div>
  );
}
export function MeetingModel({
  label,
  busy,
  onGenerate,
  onCancel,
}: {
  label: string;
  busy: boolean;
  onGenerate: (model: ModelRef) => void;
  onCancel: () => void;
}) {
  const models = useAiModels();
  const [selected, setSelected] = useState("");
  const available = models.data?.models.filter((m) => m.available) ?? [];
  const chosen = available.find((m) => modelRefKey(m.ref) === selected);
  return (
    <div className="grid min-w-0 gap-3">
      <label className="grid min-w-0 gap-1 font-medium">
        Model
        <select
          className={field}
          disabled={busy || !available.length}
          value={chosen ? selected : ""}
          onChange={(e) => setSelected(e.target.value)}
        >
          <option value="">Choose a model</option>
          {available.map((m) => (
            <option key={modelRefKey(m.ref)} value={modelRefKey(m.ref)}>
              {m.providerLabel} · {m.label}
              {m.metered ? " · Metered" : ""}
            </option>
          ))}
        </select>
      </label>
      {!available.length && !models.isPending && (
        <p role="alert">No model is available. Ask an administrator to check model access.</p>
      )}
      {chosen && (
        <p className="text-muted-foreground text-sm">
          {chosen.metered
            ? "Metered. Your organization may be charged."
            : "This counts toward your model limits."}{" "}
          Only the selected material is sent.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          className={action}
          disabled={busy || !chosen}
          onClick={() => {
            if (chosen) onGenerate(chosen.ref);
          }}
        >
          {busy ? "Preparing…" : label}
        </Button>
        <Button className={action} variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
