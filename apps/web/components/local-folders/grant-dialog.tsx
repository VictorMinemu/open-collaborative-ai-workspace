"use client";

import {
  FolderAlias,
  type FolderGrant,
  type FolderRefusal,
  type FolderRight,
  type FolderView,
} from "@ocw/contracts";
import type { FolderDesktopIdentity, FolderOutcome } from "@ocw/contracts/folder-native";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import type { Intent } from "./api";

export const rightDetails = {
  list: ["List", "See file and folder names."],
  read: ["Read", "Read the text of one file at a time."],
  search: ["Search", "Search files and see short matching snippets."],
  write: ["Write", "Propose a text edit. You approve each write separately."],
} as const;
const rightOrder: FolderRight[] = ["list", "read", "search", "write"];
export type GrantEdit = { folder?: FolderView; grant?: FolderGrant; revoke?: boolean };
interface GrantDraft {
  alias: string;
  agentId: string;
  share: boolean;
  rights: FolderRight[];
}
export function initialDraft({ folder, grant }: GrantEdit = {}): GrantDraft {
  return {
    alias: folder?.alias ?? "Project files",
    agentId: grant?.agentId ?? "",
    rights: grant?.rights ?? [],
    share: !!folder,
  };
}
export function buildFolderIntent(
  identity: FolderDesktopIdentity,
  draft: GrantDraft,
  edit: GrantEdit = {},
  allowIncrease = true,
): Intent | null {
  const { folder, grant: current } = edit;
  if (!allowIncrease && (!current || (!edit.revoke && draft.rights.some((r) => !current.rights.includes(r)))))
    return null;
  if (!FolderAlias.safeParse(draft.alias).success) return null;
  if (!draft.share) return folder ? null : { kind: "choose", alias: draft.alias };
  const { agentId, rights } = draft;
  if (current && agentId !== current.agentId) return null;
  if (!current && !identity.agents.some((a) => a.agentId === agentId)) return null;
  if (!rights.length && !edit.revoke) return null;
  const grant = { agentId, requesterId: identity.ownerId, rights };
  if (!folder) return { kind: "choose", alias: draft.alias, grant };
  if (
    !edit.revoke &&
    current?.rights.length === rights.length &&
    rights.every((r) => current.rights.includes(r))
  )
    return null;
  return {
    kind: "manage",
    folderId: folder.folderId,
    revision: folder.revision,
    agentId,
    grant: edit.revoke ? null : grant,
  };
}

interface Fields extends GrantEdit {
  identity: FolderDesktopIdentity;
  draft: GrantDraft;
  setDraft: (draft: GrantDraft) => void;
  allowIncrease: boolean;
  writeSupported: boolean;
}
export function GrantFields({
  identity,
  draft,
  setDraft,
  folder,
  grant,
  revoke,
  allowIncrease,
  writeSupported,
}: Fields) {
  const id = useId();
  const agent = identity.agents.find((a) => a.agentId === draft.agentId);
  const choices = identity.agents.filter((a) => !folder?.grants.some((g) => g.agentId === a.agentId));
  if (revoke)
    return (
      <p className="text-sm">
        Remove all access for {agent?.name ?? "this bot"} to {draft.alias} on {identity.deviceName}? Any
        server session will keep running.
      </p>
    );
  return (
    <div className="grid min-w-0 gap-4 text-sm leading-5">
      {!folder ? (
        <>
          <div className="grid gap-2">
            <label className="font-medium" htmlFor={id}>
              Folder name
            </label>
            <Input
              id={id}
              maxLength={64}
              value={draft.alias}
              className="min-h-11"
              onChange={(e) => setDraft({ ...draft, alias: e.target.value })}
              aria-invalid={!FolderAlias.safeParse(draft.alias).success}
            />
            <p className="text-[13px] text-muted-foreground">
              Use a short name. The location stays on {identity.deviceName}.
            </p>
          </div>
          <fieldset>
            <legend className="font-medium">Bot access</legend>
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="radio"
                name={id}
                checked={!draft.share}
                onChange={() => setDraft({ ...draft, share: false, agentId: "", rights: [] })}
              />
              Keep private
            </label>
            {choices.length ? (
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="radio"
                  name={id}
                  checked={draft.share}
                  onChange={() => setDraft({ ...draft, share: true })}
                />
                Give a bot access
              </label>
            ) : null}
          </fieldset>
        </>
      ) : null}
      {draft.share ? (
        <>
          {!grant ? (
            <div className="grid gap-2">
              <label htmlFor={id + "-bot"} className="font-medium">
                Bot
              </label>
              <Select
                items={choices.map((a) => ({ label: a.name, value: a.agentId }))}
                value={draft.agentId || null}
                onValueChange={(agentId) => setDraft({ ...draft, agentId: agentId ?? "", rights: [] })}
              >
                <SelectTrigger className="min-h-11" id={id + "-bot"} placeholder="Choose a bot" />
                <SelectContent>
                  {choices.map((a) => (
                    <SelectItem key={a.agentId} value={a.agentId}>
                      {a.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <fieldset className="grid gap-1">
            <legend className="mb-1 font-medium">Permissions</legend>
            {rightOrder.map((r) => {
              const [name, description] = rightDetails[r];
              const on = draft.rights.includes(r);
              const disabled =
                !grant?.rights.includes(r) &&
                (!allowIncrease || !agent || (r === "write" && !writeSupported));
              return (
                <label
                  key={r}
                  className="flex min-h-11 cursor-pointer items-start gap-3 py-1 has-disabled:cursor-default has-disabled:text-muted-foreground"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 rounded accent-primary focus-visible:ring-2 focus-visible:ring-ring"
                    checked={on}
                    disabled={disabled}
                    aria-label={name}
                    onChange={() =>
                      setDraft({
                        ...draft,
                        rights: on ? draft.rights.filter((x) => x !== r) : [...draft.rights, r],
                      })
                    }
                  />
                  <span>
                    <span className="block font-medium">{name}</span>
                    <span className="block text-[13px] text-muted-foreground leading-[18px]">
                      {description}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
          <div aria-live="polite" className="wrap-anywhere rounded-md border p-3">
            {agent ? (
              <>
                Only {identity.ownerName} can ask {agent.name} for{" "}
                {draft.rights.length
                  ? draft.rights.map((r) => rightDetails[r][0]).join(", ")
                  : "the selected permissions"}{" "}
                on {identity.deviceName}.
              </>
            ) : (
              "Choose a bot and the permissions it needs."
            )}
            <p className="mt-1 text-[13px] text-muted-foreground">
              Requested names or text go to your private conversation and its model. This does not send a
              snapshot.
            </p>
          </div>
        </>
      ) : (
        <p className="rounded-md border p-3">
          {identity.ownerName} can send a snapshot for server work later. No bot gets access.
        </p>
      )}
    </div>
  );
}

export function folderFailure(code: FolderRefusal) {
  switch (code) {
    case "conflict":
    case "changed":
    case "missing":
      return "The folder moved or overlaps another location. Choose another folder.";
    case "invalid":
    case "denied":
      return "This location or permission is unavailable. Review access.";
    case "offline":
    case "unavailable":
      return "Reconnect this computer and try again.";
    case "unsupported":
      return "This folder cannot be used safely on this computer. Choose another folder.";
    case "stale":
    case "expired":
      return "Access changed. Refresh and review access again.";
    case "busy":
      return "This folder is busy. Wait for the current operation to finish.";
    case "cancelled":
      return "Cancelled. Access has not changed.";
    default:
      return "Access could not be updated. Review access and try again.";
  }
}

interface Props extends GrantEdit {
  identity: FolderDesktopIdentity;
  allowIncrease: boolean;
  native: boolean;
  close: () => void;
  save: (intent: Intent) => Promise<FolderOutcome>;
}
export function GrantDialog({ identity, allowIncrease, native, close, save, ...edit }: Props) {
  const [draft, setDraft] = useState(() => initialDraft(edit));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const intent = buildFolderIntent(identity, draft, edit, allowIncrease);
  const run = async () => {
    if (!intent || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await save(intent);
      if (result.kind === "saved" || result.code === "cancelled") {
        close();
        return;
      }
      setError(folderFailure(result.code));
    } catch {
      setError(folderFailure("unavailable"));
    } finally {
      setBusy(false);
    }
  };
  const title = edit.revoke
    ? "Revoke access"
    : edit.grant
      ? "Edit access"
      : edit.folder
        ? "Give a bot access"
        : "Add folder";
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !busy) close();
      }}
    >
      <DialogContent
        className="gap-4 p-4 pb-[max(16px,env(safe-area-inset-bottom))] sm:max-w-[560px]"
        showClose={!busy}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {edit.folder ? edit.folder.alias : "Local folders"} · {identity.deviceName}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <GrantFields
            {...edit}
            identity={identity}
            draft={draft}
            setDraft={setDraft}
            allowIncrease={allowIncrease}
            writeSupported={edit.folder?.writeSupported ?? true}
          />
          {error ? (
            <p role="alert" className="mt-3 text-destructive text-sm">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            className="min-h-11"
            variant={edit.revoke ? "destructive" : "default"}
            disabled={!intent || busy}
            onClick={() => void run()}
          >
            {busy
              ? "Checking access…"
              : edit.revoke
                ? "Revoke access"
                : native
                  ? "Review access"
                  : "Remove permissions"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
