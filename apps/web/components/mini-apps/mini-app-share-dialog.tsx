"use client";

import type {
  MiniAppAccessView,
  MiniAppDetails,
  MiniAppGrant,
  MiniAppRights,
  MiniAppTarget,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TeamPicker } from "@/components/work-zone/visibility/team-picker";
import { isApiError } from "@/lib/api";
import {
  accessChange,
  commitAppAccess,
  matchRecipient,
  previewAppAccess,
  type Recipient,
  type ReviewedAccess,
  recipientsFor,
} from "@/lib/mini-app-share-queries";
import { useUnits } from "@/lib/org-queries";
import { useMe, useMembers } from "@/lib/queries";
import { PublicAccess } from "./public-access";

const keyOf = (target: MiniAppTarget) => target.kind + "." + target.id;
function name(target: Recipient) {
  return target.label + " · " + target.cue;
}
export function RecipientPicker({
  targets,
  selected,
  select,
}: {
  targets: Recipient[];
  selected?: MiniAppTarget | undefined;
  select: (target: Recipient | undefined) => void;
}) {
  const [filter, setFilter] = useState("");
  const shown = targets.filter((t) =>
    name(t).toLocaleLowerCase().includes(filter.toLocaleLowerCase().trim()),
  );
  const teams = shown.filter((t) => t.kind === "team");
  return (
    <div className="grid min-w-0 gap-2">
      <label className="grid gap-1 text-sm">
        Person, team or organization
        <input
          className="min-h-11 min-w-0 rounded-md border bg-background px-3 text-base sm:text-sm"
          type="search"
          placeholder="Search by name"
          value={filter}
          onChange={(e) => setFilter(e.currentTarget.value)}
          maxLength={120}
        />
      </label>
      <div className="max-h-56 overflow-y-auto rounded-md border px-2">
        {!shown.length && <p className="py-3 text-muted-foreground text-sm">No matching recipients.</p>}
        {shown
          .filter((t) => t.kind !== "team")
          .map((t) => (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm" key={keyOf(t)}>
              <input
                type="radio"
                className="size-4 shrink-0 accent-primary"
                name="app-recipient"
                checked={!!selected && keyOf(selected) === keyOf(t)}
                onChange={() => select(t)}
              />
              <span className="min-w-0 wrap-anywhere">
                {t.label} · <span className="text-muted-foreground">{t.cue}</span>
              </span>
            </label>
          ))}
        {teams.length > 0 && (
          <div className="border-t pt-2 [&_fieldset]:px-0">
            <h4 className="font-medium text-sm">Teams</h4>
            <TeamPicker
              teams={teams.map((t) => ({
                id: t.id,
                name: name(t),
                memberCount: t.memberCount ?? 0,
                kind: "team",
                active: true,
              }))}
              checked={new Set(selected?.kind === "team" ? [selected.id] : [])}
              sheet
              projectName=""
              busy={null}
              onToggle={(id) =>
                select(
                  selected?.kind === "team" && selected.id === id
                    ? undefined
                    : teams.find((t) => t.id === id),
                )
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}

type Collection = MiniAppAccessView["collections"][number];
function rightsText(c: Collection, r: MiniAppRights) {
  return c.recipient
    ? "Receive submissions"
    : ["Read", r.write && c.writable && "Edit", r.export && c.exportable && "Export CSV"]
        .filter(Boolean)
        .join(" · ");
}
export function RightsEditor({
  collections,
  rights,
  change,
}: {
  collections: Collection[];
  rights: MiniAppRights[];
  change: (rights: MiniAppRights[]) => void;
}) {
  return (
    <section className="grid min-w-0 gap-2">
      <h4 className="font-semibold text-sm">What they can change</h4>
      <p className="text-muted-foreground text-sm">
        Opening an app alone grants no record access. Choose each collection separately.
      </p>
      <div className="divide-y">
        {collections.map((c) => {
          const current = rights.find((r) => r.id === c.id);
          const update = (r?: MiniAppRights) => {
            const others = rights.filter((x) => x.id !== c.id);
            change(r ? [...others, r] : others);
          };
          return (
            <fieldset className="min-w-0 py-1 text-sm" key={c.id}>
              <legend className="wrap-anywhere pt-2 font-medium">{c.label}</legend>
              <div className="flex flex-wrap gap-x-5">
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!!current}
                    onChange={(e) =>
                      update(
                        e.currentTarget.checked
                          ? { id: c.id, read: true, write: false, export: false, recipient: c.recipient }
                          : undefined,
                      )
                    }
                  />
                  {c.recipient ? "Receive submissions" : "Read records"}
                </label>
                {c.writable && (
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={!current}
                      checked={!!current?.write}
                      onChange={(e) => current && update({ ...current, write: e.currentTarget.checked })}
                    />
                    Edit records
                  </label>
                )}
                {c.exportable && (
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={!current}
                      checked={!!current?.export}
                      onChange={(e) => current && update({ ...current, export: e.currentTarget.checked })}
                    />
                    Export CSV
                  </label>
                )}
              </div>
            </fieldset>
          );
        })}
      </div>
    </section>
  );
}
export function AccessImpact({
  view,
  target,
  removing,
}: {
  view: SavedAccess["view"];
  target: string;
  removing: boolean;
}) {
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      <h3 className="font-semibold">Who can open this app</h3>
      <p className="wrap-anywhere">
        {target} · {view.affected} eligible {view.affected === 1 ? "person" : "people"}
      </p>
      {removing ? (
        <p>
          {view.retained === 1
            ? "1 person keeps access through another grant."
            : view.retained
              ? view.retained + " people keep access through another grant."
              : "No one keeps access through another grant."}
        </p>
      ) : (
        <p>
          {view.retained === 1 ? "1 person already has" : view.retained + " people already have"} access
          through another grant.
        </p>
      )}
      <h3 className="font-semibold">What they can change</h3>
      <ul className="divide-y border-y">
        {view.collections.map((c) => {
          const after = view.effective.find((r) => r.id === c.id);
          if (!after) return null;
          return (
            <li className="space-y-1 py-2" key={c.id}>
              <p className="wrap-anywhere font-medium">{c.label}</p>
              <p className="text-muted-foreground tabular-nums">
                {after.readers} can {c.recipient ? "receive submissions" : "read"}
                {c.writable && " · " + after.writers + " can edit"}
                {c.exportable && " · " + after.exporters + " can export"}
              </p>
            </li>
          );
        })}
      </ul>
      <p>Sharing an app does not grant access to its board.</p>
      <p className="text-muted-foreground">
        Personal rows stay private. Current access rules still apply. Affected live sessions will close.
      </p>
    </section>
  );
}

export type SavedAccess = {
  releaseId: string;
  view: Pick<MiniAppAccessView, "audienceRevision" | "affected" | "retained" | "effective" | "collections">;
  target: string;
  removing: boolean;
};
export type AccessFeedback = {
  summary: SavedAccess | undefined;
  setSummary: (value: SavedAccess | undefined) => void;
};
function WorkspaceAccess({
  data,
  saved,
  close,
  setSaving,
}: {
  data: MiniAppDetails;
  saved: (result: SavedAccess) => void;
  close: () => void;
  setSaving: (busy: boolean) => void;
}) {
  const me = useMe().data;
  const people = useMembers();
  const units = useUnits();
  const cache = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [item, setItem] = useState<MiniAppTarget>();
  const [rights, setRights] = useState<MiniAppRights[]>([]);
  const [review, setReview] = useState<ReviewedAccess>();
  const [message, setMessage] = useState<string>();
  const [working, setWorking] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  if (!me || people.isError || units.isError)
    return (
      <DialogBody>
        <p role="alert">This app is unavailable.</p>
      </DialogBody>
    );
  if (!units.data || !people.data)
    return (
      <DialogBody>
        <p role="status">Checking access…</p>
      </DialogBody>
    );
  const targets = recipientsFor(me.organization, people.data.members, units.data.units);
  const grants = data.grants ?? [];
  const selected = item ? matchRecipient(targets, item) : undefined;
  const existing = (target: MiniAppTarget) => grants.find((g) => keyOf(g.target) === keyOf(target));
  const selectedName = selected ? name(selected) : "Unavailable recipient";
  const { scope, audienceRevision } = data.summary;
  function choose(target: MiniAppTarget | undefined) {
    setItem(target);
    setReview(undefined);
    setMessage(undefined);
    const prior = target && existing(target);
    setRights(
      prior?.collections
        .filter((r) => data.collections.some((c) => c.id === r.id && c.recipient === r.recipient))
        .map((r) => {
          const c = data.collections.find((c) => c.id === r.id);
          return { ...r, write: !!c?.writable && r.write, export: !!c?.exportable && r.export };
        }) ?? [],
    );
  }
  function manage(grant: MiniAppGrant) {
    choose(grant.target);
    setEditing(true);
  }
  async function run(removing: boolean) {
    if (!item || controller.current) return;
    const next = new AbortController();
    controller.current = next;
    setWorking(true);
    setSaving(true);
    setMessage(undefined);
    try {
      const request = accessChange(
        scope,
        audienceRevision,
        removing ? grants.map((g) => g.target) : targets,
        item,
        removing ? null : rights,
      );
      if (review) {
        const view = await commitAppAccess(request, review, next.signal);
        if (next.signal.aborted) return;
        const { audienceRevision, affected, retained, effective, collections } = view;
        saved({
          releaseId: scope.releaseId,
          view: { audienceRevision, affected, retained, effective, collections },
          target: selectedName,
          removing,
        });
        void cache.invalidateQueries({ queryKey: ["mini-apps"] });
      } else {
        const result = await previewAppAccess(request, next.signal);
        if (!next.signal.aborted) setReview(result);
      }
    } catch (error) {
      if (next.signal.aborted) return;
      setReview(undefined);
      setMessage(
        isApiError(error, 409)
          ? "Access changed. Review the latest grants before continuing."
          : "This recipient or app is unavailable.",
      );
      void cache.invalidateQueries({ queryKey: ["mini-apps"] });
    } finally {
      if (!next.signal.aborted) {
        controller.current = undefined;
        setWorking(false);
        setSaving(false);
      }
    }
  }
  const removing = review?.request.action.kind === "revoke";
  const current = item && existing(item);
  return (
    <>
      <DialogBody className="min-w-0 space-y-4">
        {message && (
          <p className="text-destructive-text text-sm" role="alert">
            {message}
          </p>
        )}
        {review ? (
          <AccessImpact view={review.view} target={selectedName} removing={removing} />
        ) : editing ? (
          <fieldset disabled={working} className="grid min-w-0 gap-4">
            <RecipientPicker targets={targets} selected={item} select={choose} />
            {selected ? (
              <div className="grid min-w-0 gap-3">
                <p className="wrap-anywhere font-medium text-sm">{selectedName}</p>
                <RightsEditor collections={data.collections} rights={rights} change={setRights} />
              </div>
            ) : (
              current && (
                <p className="text-sm">This recipient is unavailable. You can still remove the grant.</p>
              )
            )}
          </fieldset>
        ) : (
          <div className="space-y-3">
            <h3 className="font-semibold text-sm">Who can open this app</h3>
            {!grants.length && (
              <p className="text-muted-foreground text-sm">No one has been granted access yet.</p>
            )}
            <ul className="divide-y">
              {grants.map((grant) => {
                const target = matchRecipient(targets, grant.target);
                return (
                  <li key={keyOf(grant.target)} className="flex items-start gap-3 py-3 text-sm">
                    <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                      <p className="font-medium">{target ? name(target) : "Unavailable recipient"}</p>
                      {!grant.collections.length && <p className="text-muted-foreground">Open only</p>}
                      {grant.collections.map((r) => {
                        const c = data.collections.find((c) => c.id === r.id);
                        return c ? (
                          <p className="text-muted-foreground" key={r.id}>
                            {c.label} · {rightsText(c, r)}
                          </p>
                        ) : null;
                      })}
                    </div>
                    <Button className="min-h-11" variant="outline" onClick={() => manage(grant)}>
                      Manage
                    </Button>
                  </li>
                );
              })}
            </ul>
            <p className="text-muted-foreground text-sm">
              Sharing an app does not grant access to its board.
            </p>
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button
          className="min-h-11"
          variant="outline"
          disabled={working}
          onClick={() => {
            if (review) setReview(undefined);
            else if (editing) {
              choose(undefined);
              setEditing(false);
            } else close();
          }}
        >
          {editing ? "Cancel" : "Close"}
        </Button>
        {review ? (
          <Button
            className="min-h-11"
            variant={removing ? "destructive" : "default"}
            disabled={working || (!selected && !removing)}
            onClick={() => void run(removing)}
          >
            {removing ? "Remove access" : "Apply access"}
          </Button>
        ) : editing ? (
          <>
            {current && (
              <Button className="min-h-11" variant="ghost" disabled={working} onClick={() => void run(true)}>
                Review removal
              </Button>
            )}
            <Button className="min-h-11" disabled={working || !selected} onClick={() => void run(false)}>
              Review access
            </Button>
          </>
        ) : (
          <Button
            className="min-h-11"
            onClick={() => {
              choose(undefined);
              setEditing(true);
            }}
          >
            Add access
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

export function MiniAppShareDialog({ data, summary, setSummary }: { data: MiniAppDetails } & AccessFeedback) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState("workspace");
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const allowed = data.summary.canShare && data.active && !!data.grants;
  const confirmed =
    allowed &&
    summary?.releaseId === data.summary.scope.releaseId &&
    summary.view.audienceRevision === data.summary.audienceRevision;
  useLayoutEffect(() => {
    if (confirmed) trigger.current?.focus();
  }, [confirmed]);
  if (!allowed) return null;
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (saving) return;
          setOpen(value);
          if (value) {
            setTab("workspace");
            setSummary(undefined);
          }
        }}
      >
        <DialogTrigger render={<Button ref={trigger} className="min-h-11" variant="outline" />}>
          Manage access
        </DialogTrigger>
        <DialogContent className="max-h-[92dvh] min-w-0 sm:max-w-lg" showClose={!saving}>
          <DialogTitle>Manage access</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {data.summary.title} · Release {data.summary.number}
          </DialogDescription>
          <Tabs
            variant="underline"
            value={tab}
            onValueChange={(v) => {
              if (!saving) setTab(String(v));
            }}
          >
            <TabsList aria-label="Manage access">
              <TabsTrigger value="workspace" className="min-h-11">
                Workspace
              </TabsTrigger>
              {data.summary.canPublish && (
                <TabsTrigger value="public" className="min-h-11">
                  Public
                </TabsTrigger>
              )}
            </TabsList>
          </Tabs>
          {tab === "workspace" ? (
            <WorkspaceAccess
              key={data.summary.audienceRevision}
              data={data}
              setSaving={setSaving}
              close={() => setOpen(false)}
              saved={(result) => {
                setOpen(false);
                setSaving(false);
                setSummary(result);
              }}
            />
          ) : (
            <DialogBody>
              {open && (
                <PublicAccess
                  key={data.summary.scope.releaseId + "." + data.summary.audienceRevision}
                  data={data}
                  saving={saving}
                  setSaving={setSaving}
                />
              )}
            </DialogBody>
          )}
        </DialogContent>
      </Dialog>
      {confirmed && (
        <div className="basis-full text-sm">
          <output className="text-success-text">Access updated</output>
          <details>
            <summary className="min-h-11 cursor-pointer py-3 text-primary-text">Review access change</summary>
            <AccessImpact {...summary} />
          </details>
        </div>
      )}
    </>
  );
}
