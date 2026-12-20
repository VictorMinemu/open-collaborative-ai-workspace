"use client";

import {
  type ConversationExport,
  type ExportFormat,
  exportExtension,
  FILE_SENTENCES,
  SavedFileName,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Download, FileText, FolderLock } from "lucide-react";
import Link from "next/link";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { usePersonalAgents } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { exportConversation, exportError } from "@/lib/chat-exports";
import { fileKeys } from "@/lib/file-query-keys";
import { filesPath } from "@/lib/file-refs";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";

type Destination = ConversationExport["destination"];
type Status = "ready" | "preparing" | "saved" | "downloaded" | "secret" | "conflict";
type FormProps = {
  format: ExportFormat;
  destination: Destination;
  name: string;
  status: Status;
  error: string | null;
  acknowledged: boolean;
  fileHref: string | null;
  onDestination: (value: Destination) => void;
  onFormat: (format: ExportFormat) => void;
  onName: (value: string) => void;
  onAcknowledge: (value: boolean) => void;
  submit: () => void;
  cancel: () => void;
};
const formats = { markdown: "Markdown", pdf: "PDF" };
const destinations = { download: "Download", saved: "Save to Files" };
const fileName = (name: string, format: ExportFormat) => `${name.trim()}.${exportExtension(format)}`;
function Options<T extends string>({
  title,
  value,
  options,
  onChange,
  disabled,
}: {
  title: string;
  value: T;
  options: Record<T, string>;
  onChange: (next: T) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="grid min-w-0 grid-cols-2 gap-2" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">{title}</legend>
      {(Object.keys(options) as T[]).map((key) => (
        <label
          key={key}
          className={cn(
            "flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring",
            value === key ? "border-primary bg-primary/5 font-medium" : "text-muted-foreground",
          )}
        >
          <input
            className="size-4 shrink-0 accent-primary"
            type="radio"
            name={title}
            checked={key === value}
            onChange={() => onChange(key)}
          />
          {options[key]}
        </label>
      ))}
    </fieldset>
  );
}
export function ExportForm(p: FormProps) {
  const nameId = useId();
  const busy = p.status === "preparing";
  const saved = p.status === "saved";
  const finished = saved || p.status === "downloaded";
  const save = p.destination === "saved";
  const valid =
    !save || (p.name.trim().length > 0 && SavedFileName.safeParse(fileName(p.name, p.format)).success);
  const ack = p.status === "secret";
  const disabled = busy || !valid || (ack && !p.acknowledged) || p.status === "conflict";
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled && !finished) p.submit();
      }}
    >
      <div className="grid gap-1 text-muted-foreground text-sm">
        <p>Includes current messages and readable thread replies.</p>
        <p>Files are listed by safe name. Previous edits and unavailable items are excluded.</p>
      </div>
      {finished ? (
        <p className="flex items-center gap-2 text-sm" role="status">
          <Check className="size-4" />
          {saved ? "Private copy saved in Files." : "Your download is ready."}
        </p>
      ) : (
        <>
          <Options title="Format" value={p.format} options={formats} onChange={p.onFormat} disabled={busy} />
          <Options
            title="Destination"
            value={p.destination}
            options={destinations}
            onChange={p.onDestination}
            disabled={busy}
          />
          {save ? (
            <div className="grid gap-2">
              <label htmlFor={nameId} className="grid gap-1.5 font-medium text-sm">
                File name
                <span className="flex items-center gap-2">
                  <Input
                    id={nameId}
                    value={p.name}
                    disabled={busy}
                    autoComplete="off"
                    data-testid="export-name"
                    className="min-h-11"
                    onChange={(e) => p.onName(e.target.value)}
                    aria-invalid={!valid || p.status === "conflict"}
                  />
                  <span className="text-muted-foreground">.{exportExtension(p.format)}</span>
                </span>
              </label>
              <p className="text-sm text-muted-foreground">
                This creates a private copy. It stays in Files if the conversation changes or disappears.
              </p>
              {p.status === "conflict" ? (
                <p className="text-sm text-destructive" role="alert">
                  This file exists. Choose a different name.
                </p>
              ) : null}
              {!valid ? (
                <p className="text-sm text-destructive" role="alert">
                  Enter a valid file name without a path.
                </p>
              ) : null}
              {ack ? (
                <div className="grid gap-1 rounded-md border p-3 text-sm">
                  <p role="alert">This export may contain a secret. {FILE_SENTENCES.secret_detected}</p>
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={p.acknowledged}
                      onChange={(e) => p.onAcknowledge(e.target.checked)}
                    />
                    I want to keep this private copy.
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}
          {p.error ? (
            <p className="text-destructive text-sm" role="alert">
              {p.error}
            </p>
          ) : null}
          {busy ? (
            <p className="text-muted-foreground text-sm" role="status">
              Preparing…
            </p>
          ) : null}
        </>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={p.cancel}>
          {finished ? "Done" : "Cancel"}
        </Button>
        {finished ? (
          saved && p.fileHref ? (
            <Button className="min-h-11" render={<Link href={p.fileHref} />}>
              Open in Files
            </Button>
          ) : null
        ) : (
          <Button type="submit" data-testid="export-confirm" className="min-h-11" disabled={disabled}>
            {save ? <FolderLock /> : <Download />}
            {save ? `Save ${formats[p.format]} to Files` : `Download ${formats[p.format]}`}
          </Button>
        )}
      </div>
    </form>
  );
}

type DialogProps = { conversationId: string; onOpenChange: (value: boolean) => void; open: boolean };
export function ExportDialog(p: DialogProps) {
  return p.open ? <IdentityDialog {...p} /> : null;
}
function IdentityDialog(p: DialogProps) {
  const me = useMe({ enabled: false });
  if (!me.data || me.isError) return null;
  return <ActiveDialog {...p} key={`${me.data.organization.id}/${me.data.user.id}/${p.conversationId}`} />;
}

function ActiveDialog({ conversationId, onOpenChange }: DialogProps) {
  const query = useQueryClient();
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [destination, setDestination] = useState<Destination>("download");
  const [name, setName] = useState("Conversation");
  const [status, setStatus] = useState<Status>("ready");
  const [ack, setAck] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const url = useRef<string | null>(null);
  const key = useRef<string | null>(null);
  const personal = usePersonalAgents({ enabled: !!saved });
  const agentId = personal.data?.bots[0]?.id;
  const fileHref = saved && agentId ? filesPath(agentId, "saved", saved) : null;
  const release = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
  }, []);
  useLayoutEffect(() => release, [release]);
  const cancel = () => {
    release();
    onOpenChange(false);
  };
  const reset = () => {
    setAck(false);
    setError(null);
    setStatus("ready");
    key.current = null;
  };
  const submit = async () => {
    if (pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setError(null);
    setStatus("preparing");
    try {
      key.current ??= crypto.randomUUID();
      const input: ConversationExport =
        destination === "download"
          ? { destination, format }
          : {
              destination,
              format,
              requestId: key.current,
              name: fileName(name, format),
              ...(ack ? { acknowledgeSecrets: true } : {}),
            };
      const result = await exportConversation(conversationId, input, abort.signal);
      if (abort.signal.aborted || pending.current !== abort) return;
      if (result.destination === "saved") {
        setSaved(result.savedFileId);
        setStatus("saved");
        void query.invalidateQueries({ queryKey: fileKeys.saved });
      } else if (result.destination === "installed") {
        setStatus("downloaded");
      } else {
        const anchor = document.createElement("a");
        url.current = URL.createObjectURL(result.blob);
        anchor.href = url.current;
        anchor.download = `conversation.${exportExtension(format)}`;
        anchor.click();
        const created = url.current;
        setTimeout(() => {
          URL.revokeObjectURL(created);
          if (url.current === created) url.current = null;
        }, 1000);
        setStatus("downloaded");
      }
    } catch (e) {
      if (abort.signal.aborted) return;
      if (e instanceof DOMException && e.name === "AbortError") {
        setStatus("ready");
        return;
      }
      if (isApiError(e) && e.code === "saved_name_taken") setStatus("conflict");
      else if (isApiError(e) && e.code === "secret_detected") {
        setStatus("secret");
        setAck(false);
      } else {
        setError(exportError(e));
        setStatus("ready");
        if (isApiError(e) && e.code === "export_changed") key.current = null;
      }
    } finally {
      if (pending.current === abort) pending.current = null;
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogContent data-testid="export-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="size-4" />
            Export conversation
          </DialogTitle>
          <DialogDescription>Choose a format and where to keep this snapshot.</DialogDescription>
        </DialogHeader>
        <ExportForm
          {...{ destination, format, status, name, error, fileHref, cancel, submit }}
          acknowledged={ack}
          onAcknowledge={setAck}
          onFormat={(v) => {
            reset();
            setFormat(v);
          }}
          onName={(v) => {
            reset();
            setName(v);
          }}
          onDestination={(v) => {
            reset();
            setDestination(v);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
