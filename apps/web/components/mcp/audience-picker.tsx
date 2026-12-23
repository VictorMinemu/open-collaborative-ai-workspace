"use client";
import type { McpAudienceView, McpServerAudience } from "@ocw/contracts";
import { UserRound, UsersRound } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useUnits } from "@/lib/org-queries";

export function audienceDraft(view?: McpAudienceView): McpServerAudience {
  if (view?.kind === "user") return { kind: "user", userId: view.userId };
  if (view?.kind === "units") return { kind: "units", unitIds: view.units.map((u) => u.id) };
  return { kind: "everyone" };
}
export function sameAudience(a: McpServerAudience, b: McpServerAudience) {
  if (a.kind === "everyone") return b.kind === "everyone";
  if (a.kind === "user") return b.kind === "user" && a.userId === b.userId;
  return (
    b.kind === "units" &&
    b.unitIds.length === a.unitIds.length &&
    a.unitIds.every((id) => b.unitIds.includes(id))
  );
}
export function AudienceChip({ audience }: { audience?: McpAudienceView | undefined }) {
  if (!audience || audience.kind === "everyone") return null;
  return (
    <Badge
      variant="outline"
      className="max-w-full whitespace-normal text-xs leading-snug [overflow-wrap:anywhere] [&>svg]:shrink-0"
      data-testid="audience-chip"
    >
      {audience.kind === "user" ? (
        <>
          <UserRound />
          {"Only " + audience.name}
        </>
      ) : (
        <>
          <UsersRound />
          {audience.units.length === 1 ? audience.units[0]?.name : audience.units.length + " teams"}
        </>
      )}
    </Badge>
  );
}
type PickerProps = {
  value: McpServerAudience;
  onChange: (a: McpServerAudience) => void;
  name: string;
  proposer?: { id: string; name: string } | undefined;
};
function Teams({ value, onChange }: { value: string[]; onChange: PickerProps["onChange"] }) {
  const query = useUnits();
  const teams = query.data?.units.filter((u) => u.kind === "team" || u.kind === "department") ?? [];
  if (query.isPending) return <p aria-busy>Loading teams…</p>;
  if (query.isError)
    return (
      <button type="button" onClick={() => void query.refetch()}>
        Couldn't load teams. Try again
      </button>
    );
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1">
      <div
        className="grid max-h-52 overflow-auto overscroll-contain rounded-lg border p-1"
        data-testid="team-picker"
      >
        {teams.map((t) => (
          <label
            key={t.id}
            className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-accent/60 max-lg:min-h-11"
          >
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={value.includes(t.id)}
              disabled={value.length >= 50 && !value.includes(t.id)}
              onChange={(e) =>
                onChange({
                  kind: "units",
                  unitIds: e.target.checked ? [...value, t.id] : value.filter((id) => id !== t.id),
                })
              }
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t.name}</span>
            <span className="text-muted-foreground text-xs">{t.memberCount}</span>
          </label>
        ))}
        {!teams.length ? <p className="p-2">There are no teams to choose from.</p> : null}
      </div>
      {!value.length ? (
        <p role="alert" className="text-destructive text-xs">
          Pick at least one team.
        </p>
      ) : null}
    </div>
  );
}
export function AudiencePicker({ value, onChange, proposer, name }: PickerProps) {
  const options: { next: McpServerAudience; title: string }[] = [];
  if (proposer) {
    options.push({ next: { kind: "user", userId: proposer.id }, title: "Only " + proposer.name });
  }
  options.push(
    { next: { kind: "units", unitIds: [] }, title: "These teams and their sub-teams" },
    { next: { kind: "everyone" }, title: "Everyone in the organization" },
  );
  return (
    <fieldset
      className="grid min-w-0 grid-cols-1 gap-2 text-[13px]"
      aria-label="Who can use it"
      data-testid="audience-picker"
      data-value={value.kind}
    >
      <legend className="mb-1 font-medium text-sm">Who can use it</legend>
      <div className="flex flex-wrap gap-x-5">
        {options.map((o) => (
          <label
            key={o.next.kind}
            className="flex min-h-9 min-w-0 cursor-pointer items-center gap-2 max-lg:min-h-11"
          >
            <input
              type="radio"
              name="mcp-audience"
              className="size-4 shrink-0 accent-primary"
              checked={value.kind === o.next.kind}
              onChange={() => onChange(o.next)}
            />
            <span className="[overflow-wrap:anywhere]">{o.title}</span>
          </label>
        ))}
      </div>
      {value.kind === "units" ? <Teams value={value.unitIds} onChange={onChange} /> : null}
      {value.kind !== "everyone" ? (
        <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
          People outside this group can't see {name}, and their agents can't use it.
        </p>
      ) : null}
    </fieldset>
  );
}
export function AudienceWords({ value, proposer }: { value: McpServerAudience; proposer: string }) {
  if (value.kind === "user") return "only " + proposer;
  if (value.kind === "everyone") return "everyone";
  return <TeamNames ids={value.unitIds} />;
}
function TeamNames({ ids }: { ids: string[] }) {
  const teams = useUnits();
  if (!ids.length) return "the selected teams";
  if (ids.length > 2) return ids.length + " teams";
  return ids
    .map((id) => teams.data?.units.find((t) => t.id === id)?.name ?? "the selected team")
    .join(" and ");
}
