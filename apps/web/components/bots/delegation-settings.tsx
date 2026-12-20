"use client";
import {
  type Agent,
  DELEGATION_LIMITS,
  type DelegationSelection,
  type OrgUnit,
  RequestDelegation,
} from "@ocw/contracts";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAgents } from "@/lib/bots-queries";
import {
  delegationState,
  endPairing,
  requestPairing,
  reviewDate,
  useDelegations,
} from "@/lib/delegation-queries";
import { useUnits } from "@/lib/org-queries";

type Bot = Pick<Agent, "scope" | "status" | "id" | "name" | "username">;
type Unit = Pick<OrgUnit, "id" | "name" | "kind" | "handle">;
export function delegationTargetLabel(target: Unit | Bot) {
  if ("username" in target) return `${target.name} · @${target.username}`;
  return [target.name, target.kind, target.handle && `@${target.handle}`].filter(Boolean).join(" · ");
}
export function delegationTargets(bots: Bot[]) {
  return bots.filter((b) => b.scope === "team" && b.status === "ready");
}
export function requestSelection(
  op: string,
  choice: string,
  units: Unit[],
  bots: Bot[],
): DelegationSelection | null {
  if (!choice) return null;
  if (op === "create" && (choice === "organization" || units.some((u) => u.id === choice)))
    return { operation: "create", unitId: choice === "organization" ? null : choice };
  if (op === "configure" && delegationTargets(bots).some((b) => b.id === choice))
    return { operation: "configure", targetId: choice };
  return null;
}
const control =
  "w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-base max-lg:min-h-11 md:text-sm";
const label = "grid min-w-0 gap-1.5 text-[13px] font-medium";
export function DelegationRequestForm({
  agentId,
  units,
  bots,
  busy,
  onSubmit,
}: {
  agentId: string;
  units: Unit[];
  bots: Bot[];
  busy: boolean;
  onSubmit: (body: RequestDelegation) => void;
}) {
  const [op, setOp] = useState(""),
    [choice, setChoice] = useState(""),
    [until, setUntil] = useState("");
  const [name, setName] = useState(false),
    [description, setDescription] = useState(false);
  const selection = requestSelection(op, choice, units, bots);
  const destination =
    selection?.operation === "configure"
      ? bots.find((b) => b.id === selection.targetId)
      : selection?.unitId
        ? units.find((u) => u.id === selection.unitId)
        : undefined;
  const time = Date.parse(until);
  const valid = time > Date.now() && time <= Date.now() + DELEGATION_LIMITS.days * 86400000;
  const prepared =
    selection && valid
      ? RequestDelegation.safeParse({
          agentId,
          selection,
          fields: [...(name || op === "create" ? ["name"] : []), ...(description ? ["description"] : [])],
          expiresAt: new Date(time).toISOString(),
        })
      : null;
  const hint = useId();
  return (
    <form
      className="grid min-w-0 gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (prepared?.success && !busy && Date.parse(prepared.data.expiresAt) > Date.now())
          onSubmit(prepared.data);
      }}
    >
      <p className="text-muted-foreground text-sm">
        Select one task for this bot to propose. Each change still needs your approval.
      </p>
      <label className={label}>
        Task
        <select
          className={control}
          value={op}
          disabled={busy}
          onChange={(e) => {
            setOp(e.target.value);
            setChoice("");
            setName(false);
            setDescription(false);
          }}
        >
          <option value="">Choose a task</option>
          <option value="create">Create team bots</option>
          <option value="configure">Edit bot names and descriptions</option>
        </select>
      </label>
      {op && (
        <label className={label}>
          {op === "create" ? "Organization or unit" : "Team bot"}
          <select
            className={control}
            value={choice}
            aria-describedby={destination ? `${hint}-destination` : undefined}
            disabled={busy}
            onChange={(e) => setChoice(e.target.value)}
          >
            <option value="">Choose one</option>
            {op === "create" ? (
              <>
                <option value="organization">This organization</option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {delegationTargetLabel(u)}
                  </option>
                ))}
              </>
            ) : (
              delegationTargets(bots).map((b) => (
                <option value={b.id} key={b.id}>
                  {delegationTargetLabel(b)}
                </option>
              ))
            )}
          </select>
        </label>
      )}
      {op === "configure" && (
        <p className="text-muted-foreground text-sm">
          Each successful edit ends this pairing. Pair again for the next edit.
        </p>
      )}
      {destination && (
        <output
          id={`${hint}-destination`}
          aria-label="Selected destination"
          className="min-w-0 text-muted-foreground text-sm [overflow-wrap:anywhere]"
        >
          <bdi>{delegationTargetLabel(destination)}</bdi>
        </output>
      )}
      {op && (
        <fieldset className="grid gap-1 text-sm">
          <legend className="font-medium text-[13px]">Allowed fields</legend>
          <label className="flex items-center gap-2 max-lg:min-h-11">
            <input
              type="checkbox"
              disabled={busy || op === "create"}
              checked={op === "create" || name}
              onChange={(e) => setName(e.target.checked)}
            />
            Name{op === "create" ? " (required)" : ""}
          </label>
          <label className="flex items-center gap-2 max-lg:min-h-11">
            <input
              type="checkbox"
              disabled={busy}
              checked={description}
              onChange={(e) => setDescription(e.target.checked)}
            />
            Description
          </label>
        </fieldset>
      )}
      <label htmlFor={`${hint}-date`} className={label}>
        End time
        <Input
          id={`${hint}-date`}
          className="max-lg:min-h-11 max-md:text-base"
          type="datetime-local"
          value={until}
          disabled={busy}
          onChange={(e) => setUntil(e.target.value)}
          aria-describedby={hint}
          required
        />
      </label>
      <p id={hint} className="text-muted-foreground text-xs tabular-nums">
        {valid ? reviewDate(new Date(time).toISOString()) : "Choose a local time within the next 30 days."}
      </p>
      <Button className="max-lg:min-h-11" type="submit" disabled={busy || !prepared?.success}>
        {busy ? "Checking…" : "Request pairing"}
      </Button>
    </form>
  );
}

export function DelegationSettings({ agent }: { agent: Agent }) {
  const q = useDelegations(false),
    units = useUnits(),
    bots = useAgents();
  if (q.org !== agent.organizationId || agent.scope !== "personal" || q.user !== agent.ownerUserId)
    return null;
  const items = q.items?.filter((p) => p.actor.id === agent.id && p.requester.id === q.user);
  return (
    <div data-testid="delegation-settings" className="grid min-w-0 gap-4">
      {q.error && <p role="alert">{q.error}</p>}
      {!items ? (
        q.unavailable ? (
          <Button variant="outline" onClick={q.refresh}>
            Check status
          </Button>
        ) : (
          <p role="status">Checking permissions…</p>
        )
      ) : (
        <>
          <div className="grid gap-3" aria-live="polite">
            {items.map((p) => (
              <div key={p.id} className="grid gap-1 rounded-xl border p-3 text-sm">
                <strong>{delegationState(p)}</strong>
                <p className="wrap-anywhere">
                  {p.selection.operation === "create"
                    ? "Create team bots"
                    : "Edit bot names and descriptions"}{" "}
                  · {p.scopeName}
                </p>
                <p className="text-muted-foreground text-xs">
                  {p.fields.join(", ")} ·{" "}
                  <time dateTime={p.expiresAt} className="tabular-nums">
                    {reviewDate(p.expiresAt)}
                  </time>
                </p>
                {(p.status === "active" || p.status === "requested") && (
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-1 justify-self-start max-lg:min-h-11"
                    disabled={q.busy}
                    onClick={() => void q.run((signal) => endPairing(p, "revoke", signal))}
                  >
                    End permission
                  </Button>
                )}
              </div>
            ))}
          </div>
          {agent.status === "ready" && !units.isFetching && !bots.isFetching ? (
            <DelegationRequestForm
              key={agent.id}
              agentId={agent.id}
              units={units.data?.units ?? []}
              bots={bots.data?.agents ?? []}
              busy={q.busy}
              onSubmit={(body) => void q.run((signal) => requestPairing(body, signal))}
            />
          ) : (
            <p className="text-sm">A ready personal bot is required to request pairing.</p>
          )}
        </>
      )}
    </div>
  );
}
