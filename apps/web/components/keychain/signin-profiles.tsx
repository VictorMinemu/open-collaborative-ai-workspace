"use client";

import type { SignInProfile } from "@ocw/contracts";
import { KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { useSignInProfiles } from "@/lib/signin-profiles";
import { KeyImportDialog } from "./import-dialog";
import { type ProfileDialogMode, SignInProfileDialog } from "./signin-profile-dialog";

const access = { personal: "Personal", shared: "Shared by you", recipient: "Shared with you" };
const target = "max-md:min-h-11";
export function SignInProfileRow({
  item,
  onEdit,
}: {
  item: SignInProfile;
  onEdit: (mode: ProfileDialogMode) => void;
}) {
  const expired = item.status === "expired" || Date.parse(item.expiresAt) <= Date.now();
  return (
    <li className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
      <div className="grid min-w-0 flex-1 basis-56 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-medium">{item.alias}</span>
          <Badge variant="secondary">{access[item.access]}</Badge>
        </div>
        <span className="break-all text-sm">{item.origin}</span>
        <p className="text-muted-foreground text-xs">
          {expired ? "Expired" : "Expires"} {dateTimeText(new Date(item.expiresAt))}
          {item.access === "shared" ? ` · ${item.recipientIds.length} selected` : null}
          {item.access !== "recipient" && item.factorEnabled ? " · Two-factor enabled" : null}
        </p>
      </div>
      {item.access === "recipient" ? (
        <p className="text-muted-foreground text-xs">Use during a private request only</p>
      ) : (
        <div className="flex flex-wrap gap-1">
          <Button
            size="sm"
            className={target}
            variant="outline"
            onClick={() => onEdit({ kind: "replace", item })}
          >
            {expired ? "Renew" : "Replace"}
          </Button>
          {item.access === "shared" ? (
            <Button
              size="sm"
              className={target}
              variant="ghost"
              onClick={() => onEdit({ kind: "share", item })}
            >
              Manage people
            </Button>
          ) : null}
          <Button
            size="sm"
            className={target}
            variant="ghost"
            onClick={() => onEdit({ kind: "remove", item })}
          >
            Remove
          </Button>
        </div>
      )}
    </li>
  );
}

export function SignInProfiles() {
  const { query, refresh, identity } = useSignInProfiles();
  const [editing, setEditing] = useState<{ mode: ProfileDialogMode; identity: string; days: number } | null>(
    null,
  );
  const list = query.isError ? null : query.data;
  const edit = (mode: ProfileDialogMode) => {
    if (list) setEditing({ mode, identity, days: list.maxDays });
  };
  const mode = editing?.mode;
  const current =
    editing &&
    editing.identity === identity &&
    list &&
    editing.days === list.maxDays &&
    mode &&
    (mode.kind === "create" ||
      list.items.some((i) => i.id === mode.item.id && i.revision === mode.item.revision));
  return (
    <section aria-labelledby="saved-sign-ins" className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h2 id="saved-sign-ins" className="font-semibold text-[15px] tracking-tight">
            Saved sign-ins
          </h2>
          <p className="mt-0.5 max-w-prose text-muted-foreground text-sm">
            The agent you signed in with from the chat uses the one you saved by itself, for you only. Any
            other agent asks you on a card first. Codes are never saved.
          </p>
        </div>
        {list ? <KeyImportDialog key={identity} refresh={refresh} /> : null}
        <Button className={target} disabled={!list} onClick={() => edit({ kind: "create" })}>
          <Plus aria-hidden />
          Add sign-in
        </Button>
      </div>
      {query.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          Couldn’t load sign-ins.{" "}
          <Button variant="outline" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      ) : !list ? (
        <p className="text-muted-foreground text-sm">Loading saved sign-ins…</p>
      ) : list.items.length ? (
        <ul className="min-w-0 divide-y rounded-xl border bg-card text-sm">
          {list.items.map((item) => (
            <SignInProfileRow key={item.id} item={item} onEdit={edit} />
          ))}
        </ul>
      ) : (
        <p className="flex items-center gap-3 rounded-xl border border-dashed p-5 text-muted-foreground text-sm">
          <KeyRound aria-hidden className="size-4" />
          No saved sign-ins yet.
        </p>
      )}
      {current ? (
        <SignInProfileDialog
          key={identity}
          mode={mode}
          days={list.maxDays}
          factorAvailable={
            !!list.factorOrigin && (mode.kind === "create" || list.factorOrigin === mode.item.origin)
          }
          refresh={refresh}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}
