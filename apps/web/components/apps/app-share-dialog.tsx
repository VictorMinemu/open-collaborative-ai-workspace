"use client";

import type { AppCard, AppPerson, AppShareInput, AppShares, AppShareView, AppUnshare } from "@ocw/contracts";
import { Building2, Check, Link2, Search, UsersRound, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useCopy } from "@/hooks/use-copy";
import { shareUrl } from "@/lib/ai-share-queries";
import { errorMessage } from "@/lib/api";
import {
  appPath,
  useAppPeople,
  useAppShares,
  useShareApp,
  useTransferApp,
  useUnshareApp,
} from "@/lib/app-queries";
import { useMembers } from "@/lib/queries";
import { installedTransfer } from "@/lib/workspace-transfer";

/**
 * Who has an app (ADR-0173). Every choice is applied at once, for as long as it stays in the list. The whole company
 * needs an administrator, and the row says so while it waits.
 */

type Role = AppShareInput["role"];
const ROLES: readonly { value: Role; label: string; about: string }[] = [
  { value: "view", label: "Can look", about: "Sees what is in it." },
  { value: "use", label: "Can use", about: "Also adds and changes what is in it." },
  { value: "edit", label: "Can edit", about: "Also changes the app itself." },
];
const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const targetOf = (s: Pick<AppShareView, "kind" | "id">) =>
  (s.kind === "company" ? { kind: "company" } : { kind: s.kind, id: s.id }) as AppUnshare;

function RoleSelect({
  value,
  of,
  roles = ROLES,
  disabled,
  onChange,
}: {
  value: string;
  of: string;
  roles?: typeof ROLES;
  disabled: boolean;
  onChange: (role: Role) => void;
}) {
  return (
    <Select
      items={roles.map(({ value, label }) => ({ value, label }))}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        const role = roles.find((r) => r.value === next)?.value;
        if (role && role !== value) onChange(role);
      }}
    >
      <SelectTrigger aria-label={`What ${of} can do`} className="w-auto shrink-0 max-md:h-11" />
      <SelectContent>
        {roles.map((r) => (
          <SelectItem key={r.value} value={r.value} className="max-md:min-h-11">
            <span className="grid">
              <span>{r.label}</span>
              <span className="text-muted-foreground text-xs">{r.about}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Icon({ kind, id, name, avatarUrl }: Pick<AppShareView, "kind" | "id" | "name" | "avatarUrl">) {
  if (kind === "person")
    return <UserAvatar name={name} src={avatarUrl} seed={id ?? name} className="size-8 text-[11px]" />;
  const Shape = kind === "team" ? UsersRound : Building2;
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-secondary">
      <Shape aria-hidden className="size-4" />
    </span>
  );
}

function Row({
  icon,
  name,
  note,
  children,
}: {
  icon: ReactNode;
  name: string;
  note?: string;
  children?: ReactNode;
}) {
  return (
    <li className="flex min-h-13 min-w-0 items-center gap-2.5">
      {icon}
      <span className="grid min-w-0 flex-1">
        <span className="truncate text-sm">{name}</span>
        {note ? <span className="text-muted-foreground text-xs">{note}</span> : null}
      </span>
      {children}
    </li>
  );
}

export function ShareAppDialog({ app, close }: { app: AppCard; close: () => void }) {
  const shares = useAppShares(app.id);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent data-testid="app-share-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">{`Share “${app.name}”`}</DialogTitle>
        </DialogHeader>
        {shares.isPending ? (
          <div role="status" aria-label="Loading" className="grid gap-3">
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
          </div>
        ) : shares.isError ? (
          <p role="alert" className="text-sm">
            {errorMessage(shares.error)}
          </p>
        ) : (
          <Sharing app={app} data={shares.data} close={close} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Sharing({ app, data, close }: { app: AppCard; data: AppShares; close: () => void }) {
  const share = useShareApp(app.id);
  const unshare = useUnshareApp(app.id);
  const { copy, copied } = useCopy();
  const [giving, setGiving] = useState(false);
  const busy = share.isPending || unshare.isPending;
  const failed = share.error ?? unshare.error;
  const give = (input: AppShareInput) => {
    unshare.reset();
    share.mutate(input);
  };
  const company = data.shares.find((s) => s.kind === "company");
  if (giving) return <Transfer app={app} back={() => setGiving(false)} close={close} />;
  return (
    <>
      <div className="grid min-w-0 gap-4">
        {app.ownerLeft ? (
          <p className="text-sm">{`${app.owner?.name ?? "Its owner"} is not in the company any more. Choose who keeps the app.`}</p>
        ) : null}
        {data.canShare ? (
          <Find
            data={data}
            owner={app.owner?.id ?? null}
            disabled={busy}
            pick={(who) => give({ ...who, role: "use" })}
          />
        ) : null}
        <ul aria-label="Who has it" className="scrollbar-thin -mr-2 max-h-[45dvh] overflow-y-auto pr-2">
          {app.owner ? (
            <Row
              icon={
                <Icon kind="person" id={app.owner.id} name={app.owner.name} avatarUrl={app.owner.avatarUrl} />
              }
              name={app.owner.name}
              note="Owner"
            >
              {data.canTransfer ? (
                <Button variant="ghost" size="sm" className="max-md:h-11" onClick={() => setGiving(true)}>
                  Give to someone…
                </Button>
              ) : null}
            </Row>
          ) : null}
          {data.shares.map((s) => (
            <Row
              key={`${s.kind} ${s.id ?? ""} ${s.waiting}`}
              icon={<Icon {...s} />}
              name={s.name}
              note={
                s.waiting
                  ? "Waiting for an administrator"
                  : s.members === null
                    ? undefined
                    : people(s.members)
              }
            >
              {data.canShare && !s.waiting ? (
                <RoleSelect
                  value={s.role}
                  of={s.name}
                  roles={s.kind === "company" ? ROLES.slice(0, 2) : ROLES}
                  disabled={busy}
                  onChange={(role) => give({ ...targetOf(s), role })}
                />
              ) : (
                <span className="shrink-0 text-muted-foreground text-xs">
                  {ROLES.find((r) => r.value === s.role)?.label}
                </span>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                className="max-md:size-11"
                aria-label={s.waiting ? "Stop asking" : `Remove ${s.name}`}
                disabled={busy}
                onClick={() => {
                  share.reset();
                  unshare.mutate(targetOf(s));
                }}
              >
                <X aria-hidden />
              </Button>
            </Row>
          ))}
          {data.canShare && !company ? (
            <Row
              icon={<Icon kind="company" id={null} name="" avatarUrl={null} />}
              name="Everyone in the company"
              note={data.companyNow ? undefined : "An administrator approves it first"}
            >
              <Button
                variant="outline"
                size="sm"
                className="max-md:h-11"
                disabled={busy}
                onClick={() => give({ kind: "company", role: "use" })}
              >
                {data.companyNow ? "Share" : "Ask"}
              </Button>
            </Row>
          ) : null}
        </ul>
        {failed ? (
          <p role="alert" className="text-destructive text-sm">
            {errorMessage(failed)}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        {/* The installed app has no address of its own that somebody else could open. */}
        {installedTransfer() ? null : (
          <Button
            variant="outline"
            className="min-h-11 sm:mr-auto"
            onClick={() =>
              copy(shareUrl(appPath(app.id))).catch(() => toast.error("The link could not be copied."))
            }
          >
            {copied ? <Check /> : <Link2 />}
            {copied ? "Copied" : "Copy link"}
          </Button>
        )}
        <Button className="min-h-11" onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

type Found = Pick<AppShareView, "id" | "name" | "avatarUrl" | "members"> & {
  kind: "person" | "team";
  id: string;
};

function Find({
  data,
  owner,
  disabled,
  pick,
}: {
  data: AppShares;
  owner: string | null;
  disabled: boolean;
  pick: (who: { kind: "person" | "team"; id: string }) => void;
}) {
  const members = useMembers();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // On the click, not when the focus leaves: closing moves what is below, and a press on it would land beside it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("click", outside);
    return () => document.removeEventListener("click", outside);
  }, [open]);
  const wanted = query.trim().toLocaleLowerCase();
  const has = new Set([owner, ...data.shares.map((s) => s.id)]);
  const all: Found[] = [
    ...data.teams.map((t) => ({ kind: "team" as const, ...t, avatarUrl: null })),
    ...(members.data?.members ?? []).map((m) => ({
      kind: "person" as const,
      id: m.userId,
      name: m.displayName,
      avatarUrl: m.avatarUrl ?? null,
      members: null,
    })),
  ];
  const found = all
    .filter((f) => !has.has(f.id) && f.name.toLocaleLowerCase().includes(wanted))
    .slice(0, wanted ? 20 : 8);
  return (
    <div ref={box} className="grid gap-1.5">
      <div className="relative">
        {members.isPending ? (
          <Spinner className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
        ) : (
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
        )}
        <Input
          aria-label="Add people or teams"
          placeholder="Add people or teams"
          autoComplete="off"
          className="h-11 pl-9 max-md:text-base"
          value={query}
          disabled={disabled}
          onClick={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !open) return;
            e.stopPropagation();
            setOpen(false);
          }}
        />
      </div>
      {open ? (
        <ul
          aria-label="People and teams"
          className="scrollbar-thin max-h-56 overflow-y-auto rounded-lg border bg-popover p-1"
        >
          {found.map((f) => (
            <li key={`${f.kind} ${f.id}`}>
              <button
                type="button"
                className="flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent"
                onClick={() => {
                  pick({ kind: f.kind, id: f.id });
                  setQuery("");
                  setOpen(false);
                }}
              >
                <Icon {...f} />
                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                {f.members === null ? null : (
                  <span className="text-muted-foreground text-xs">{people(f.members)}</span>
                )}
              </button>
            </li>
          ))}
          {found.length ? null : (
            <li className="px-2 py-3 text-muted-foreground text-sm">
              {members.isPending
                ? "Looking…"
                : wanted
                  ? `Nobody matches “${query.trim()}”.`
                  : "Everybody has it."}
            </li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

function Transfer({ app, back, close }: { app: AppCard; back: () => void; close: () => void }) {
  const having = useAppPeople(app.id, true);
  const transfer = useTransferApp(app.id);
  const [to, setTo] = useState<AppPerson | null>(null);
  const others = having.data?.people.filter((p) => p.id !== app.owner?.id) ?? [];
  return (
    <>
      <div className="grid gap-3">
        <p className="text-sm">
          The new owner decides who has the app and can delete it.
          {app.role === "owner" ? " You can still edit it." : ""}
        </p>
        {having.isPending ? (
          <Skeleton className="h-11" />
        ) : others.length ? (
          <ul aria-label="New owner" className="scrollbar-thin max-h-[45dvh] overflow-y-auto">
            {others.map((p) => (
              <li key={p.id}>
                <label className="flex min-h-12 cursor-pointer items-center gap-2.5 rounded-md px-2 text-sm hover:bg-accent has-checked:bg-accent">
                  <input
                    type="radio"
                    name="new-owner"
                    className="size-4 accent-primary"
                    checked={to?.id === p.id}
                    onChange={() => setTo(p)}
                  />
                  <Icon kind="person" id={p.id} name={p.name} avatarUrl={p.avatarUrl} />
                  <span className="min-w-0 truncate">{p.name}</span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground text-sm">
            {having.isError
              ? errorMessage(having.error)
              : "Nobody else has this app. Share it with them first."}
          </p>
        )}
        {transfer.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {errorMessage(transfer.error)}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button variant="outline" className="min-h-11" onClick={back}>
          Back
        </Button>
        <Button
          className="min-h-11"
          disabled={!to || transfer.isPending}
          onClick={() =>
            to &&
            transfer.mutate(to.id, {
              onSuccess: () => {
                toast.success(`“${app.name}” is ${to.name}’s now`);
                close();
              },
            })
          }
        >
          {transfer.isPending ? <Spinner /> : null}
          {to ? `Give to ${to.name}` : "Give"}
        </Button>
      </DialogFooter>
    </>
  );
}
