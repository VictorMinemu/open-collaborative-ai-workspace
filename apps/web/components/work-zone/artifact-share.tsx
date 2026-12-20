"use client";

import {
  type SessionArtifactItem,
  type SessionArtifactSharing,
  sessionArtifactContentType,
} from "@ocw/contracts";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ArtifactChange, ArtifactFile, ArtifactPerson, ArtifactPolicy } from "@/lib/session-artifacts";
import type { EditorScope } from "./open-in-editor";

const button = "min-h-11 h-auto whitespace-normal [overflow-wrap:anywhere]";
export interface ShareOptions {
  policy?: SessionArtifactSharing;
  participants: ArtifactPerson[];
  publish: (file: ArtifactFile, generation: string, recipients: string[], submitted: () => void) => void;
  pending: boolean;
}

function Person({ userId, name, self }: ArtifactPerson) {
  return (
    <span className="grid min-w-0 gap-0.5">
      <bdi>
        {name}
        {self ? " (you)" : ""}
      </bdi>
      <bdi className="font-mono text-xs text-muted-foreground">{userId}</bdi>
    </span>
  );
}

export function ShareChoices({
  file,
  policy,
  participants,
  pending,
  confirm,
  cancel,
}: {
  file: ArtifactFile;
  policy: ArtifactPolicy;
  participants: ArtifactPerson[];
  pending: boolean;
  confirm: (ids: string[]) => void;
  cancel: () => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const choices = participants.filter((person) => policy.recipientIds.includes(person.userId));
  const valid = ids.length > 0 && ids.every((id) => choices.some((person) => person.userId === id));
  const label = useId();
  return (
    <div className="grid min-w-0 gap-3">
      <p id={label}>
        Share a copy of <bdi className="font-mono">{file.path}</bdi> in <strong>Session files</strong>.{" "}
        {policy.mode === "encrypted_only" ? "Encrypted storage only" : "Encrypted storage enabled"}. Kept for
        up to {policy.retentionDays} {policy.retentionDays === 1 ? "day" : "days"}.
      </p>
      <p className="text-muted-foreground">
        Selected people can preview while they have access. Download requires separate permission.
      </p>
      <fieldset className="grid min-w-0" disabled={pending} aria-describedby={label}>
        <legend className="font-medium">Choose recipients</legend>
        {choices.map((person) => (
          <label key={person.userId} className="flex min-h-11 items-center gap-2 py-1">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={ids.includes(person.userId)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setIds((previous) =>
                  checked ? [...previous, person.userId] : previous.filter((id) => id !== person.userId),
                );
              }}
            />
            <Person {...person} />
          </label>
        ))}
      </fieldset>
      <Button
        className={button}
        disabled={!valid || pending}
        onClick={() => {
          if (valid && !pending) confirm(ids);
        }}
      >
        Confirm share
      </Button>
      <Button className={button} variant="outline" disabled={pending} onClick={cancel}>
        Cancel
      </Button>
    </div>
  );
}

export function ArtifactShare({
  scope,
  checkoutGeneration,
  file,
  options,
  clear,
}: EditorScope & { file: ArtifactFile; options: ShareOptions; clear: () => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const { policy, participants, pending } = options;
  const revision = policy && "policyRevision" in policy ? policy.policyRevision : undefined;
  useLayoutEffect(() => {
    if (open && revision !== undefined) panel.current?.querySelector("input")?.focus();
  }, [open, revision]);
  if (
    !policy ||
    !scope.current() ||
    scope.signal.aborted ||
    !scope.viewer ||
    !(Date.parse(file.expiresAt) > Date.now())
  )
    return null;
  if (!("recipientIds" in policy))
    return (
      <p role="status">
        {policy.mode === "disabled"
          ? "File storage is disabled for this workspace."
          : "File storage is unavailable."}
      </p>
    );
  if (!sessionArtifactContentType(file.path))
    return <p className="text-muted-foreground">Only text and Markdown files can be shared.</p>;
  if (policy.checkoutGeneration !== checkoutGeneration)
    return <p role="status">The host or checkout changed. Reconnect and select the file again.</p>;
  if (!participants.some((person) => policy.recipientIds.includes(person.userId)))
    return <p role="status">No eligible recipients.</p>;
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div className="grid min-w-0 gap-2">
      <Button
        ref={trigger}
        className={button}
        variant="outline"
        disabled={pending}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        Share file
      </Button>
      {open ? (
        <div id={id} ref={panel}>
          <ShareChoices
            key={policy.policyRevision}
            file={file}
            policy={policy}
            participants={participants}
            pending={pending}
            cancel={close}
            confirm={(ids) => {
              if (scope.current() && !scope.signal.aborted && Date.parse(file.expiresAt) > Date.now()) {
                // Keep this review mounted on policy conflicts. A new policy
                // requires a fresh choice, and a late response cannot clear a new selection.
                options.publish(file, checkoutGeneration, ids, () => {
                  if (trigger.current) clear();
                });
              }
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

interface AccessProps {
  item: SessionArtifactItem;
  participants: ArtifactPerson[];
  pending: boolean;
  change: ArtifactChange;
}

export function ArtifactAccess({ item, participants, pending, change }: AccessProps) {
  const [selected, setSelected] = useState<string>();
  const selectId = useId();
  const select = useRef<HTMLSelectElement>(null);
  if (!item.canShare || !item.shares) return null;
  const people = new Map(
    participants.filter((person) => !person.self).map((person) => [person.userId, person]),
  );
  for (const share of item.shares) {
    if (share.state === "active" && !people.has(share.recipientId))
      people.set(share.recipientId, { userId: share.recipientId, name: "Current recipient" });
  }
  if (!people.size) return null;
  const target = selected && people.get(selected);
  const active = item.shares.some((entry) => entry.recipientId === selected && entry.state === "active");
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer py-3 text-sm font-medium">Manage access</summary>
      <div className="grid min-w-0 gap-2">
        <label htmlFor={selectId}>
          Access to <bdi>{item.filename}</bdi> (version {item.version})
        </label>
        <select
          className="min-h-11 w-full min-w-0 rounded-md border bg-background px-2 text-base"
          id={selectId}
          ref={select}
          disabled={pending}
          value={selected ?? ""}
          onChange={(e) => setSelected(e.currentTarget.value)}
        >
          <option value="">Choose one person</option>
          {[...people.values()].map((person) => (
            <option key={person.userId} value={person.userId}>
              {person.name} · {person.userId}
            </option>
          ))}
        </select>
        {target ? (
          <>
            <Person {...target} />
            <p className="text-muted-foreground">
              {active
                ? "Revoke this person’s access to this version. Copies already downloaded will remain."
                : "Grant preview access to this version. Download requires separate permission."}
            </p>
            <Button
              className={button}
              variant="outline"
              disabled={pending}
              onClick={() => {
                select.current?.focus();
                setSelected(undefined);
                void change(item, target.userId, active ? "revoke" : "grant");
              }}
            >
              {active ? "Revoke access" : "Grant access"}
            </Button>
          </>
        ) : null}
      </div>
    </details>
  );
}
