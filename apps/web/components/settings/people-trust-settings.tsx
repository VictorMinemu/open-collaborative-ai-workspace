"use client";

import type { Member, PersonTrustLevel, PersonTrustList } from "@ocw/contracts";
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { UserAvatar } from "@/components/ui/avatar";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api";
import {
  organizationLimitLine,
  TRUST_LEVELS,
  usePersonTrust,
  useSetPersonTrust,
} from "@/lib/person-trust-queries";
import { useMe, useMembers } from "@/lib/queries";

/**
 * Settings › Requests from people (ADR-0151): what the person's agent does when a colleague asks something through
 * theirs. Asking first is the default, so only the people with another choice are listed; the search finds anybody else.
 * Each change saves at once. The same choice can be made in the chat and on a request's card.
 */
type Person = Pick<Member, "userId" | "displayName"> & { avatarUrl?: string | null };
const SHOWN = 8;

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** Without a search, the people with a choice of their own; with one, the colleagues whose name matches. */
export function trustRows(
  list: PersonTrustList,
  members: readonly Person[],
  viewerId: string | null,
  query: string,
): Array<{ userId: string; name: string; level: PersonTrustLevel }> {
  const level = new Map(list.people.map((p) => [p.userId, p.level]));
  const q = plain(query);
  if (!q) return list.people.filter((p) => p.level !== "ask");
  return members
    .filter((m) => m.userId !== viewerId && plain(m.displayName).includes(q))
    .slice(0, SHOWN)
    .map((m) => ({ userId: m.userId, name: m.displayName, level: level.get(m.userId) ?? "ask" }));
}

export function PeopleTrustSettings() {
  const trust = usePersonTrust();
  const members = useMembers();
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const save = useSetPersonTrust();
  const [query, setQuery] = useState("");
  const people = useMemo(
    () => (members.data?.members ?? []).filter((m) => m.status === "active"),
    [members.data],
  );
  if (trust.isPending) return <Skeleton className="h-64 rounded-2xl" />;
  if (trust.isError)
    return (
      <div className="rounded-xl border bg-card">
        <ServerUnreachable onRetry={() => trust.refetch()} retrying={trust.isFetching} />
      </div>
    );
  return (
    <PeopleTrustList
      list={trust.data}
      rows={trustRows(trust.data, people, me, query)}
      query={query}
      onQuery={setQuery}
      saving={save.isPending ? (save.variables?.userId ?? null) : null}
      onChange={(userId, level) =>
        save.mutate(
          { userId, level },
          {
            onSuccess: () => toast.success("Saved"),
            onError: (err) => toast.error("Couldn't save", { description: errorMessage(err) }),
          },
        )
      }
    />
  );
}

export function PeopleTrustList({
  list,
  rows,
  query,
  onQuery,
  saving,
  onChange,
}: {
  list: PersonTrustList;
  rows: ReturnType<typeof trustRows>;
  query: string;
  onQuery: (q: string) => void;
  saving: string | null;
  onChange: (userId: string, level: PersonTrustLevel) => void;
}) {
  const limit = organizationLimitLine(list.maximum);
  const levels = TRUST_LEVELS.filter((l) => l.value !== "always" || list.maximum === "always");
  return (
    <div className="grid gap-6" data-testid="people-trust">
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        {TRUST_LEVELS.map((l) => (
          <div key={l.value} className="contents">
            <dt className="font-medium">{l.label}</dt>
            <dd className="text-muted-foreground max-sm:mb-1">{l.hint}</dd>
          </div>
        ))}
      </dl>
      {limit ? (
        <p role="status" className="rounded-xl border bg-muted/40 px-4 py-3 text-sm">
          {limit}
        </p>
      ) : null}
      {list.maximum === "off" ? null : (
        <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
          <div className="relative border-b p-3">
            <Search
              aria-hidden
              className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-6 size-4 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              placeholder="Find a person"
              aria-label="Find a person"
              data-testid="people-trust-search"
              className="h-11 pl-9 sm:h-9"
            />
          </div>
          {rows.length === 0 ? (
            <p
              className="px-4 py-8 text-center text-muted-foreground text-sm"
              data-testid="people-trust-empty"
            >
              {query.trim()
                ? "Nobody has that name."
                : "Your agent asks you about everyone. Find a person to change it."}
            </p>
          ) : (
            <ul className="divide-y">
              {rows.map((p) => {
                // Above the organization's limit the stored choice stays, but asking is what happens.
                const level = p.level === "always" && list.maximum !== "always" ? "ask" : p.level;
                return (
                  <li
                    key={p.userId}
                    data-testid="people-trust-row"
                    data-level={level}
                    className="flex min-h-14 items-center gap-3 px-4 py-2.5"
                  >
                    <UserAvatar name={p.name} className="size-8 text-xs" />
                    <bdi className="min-w-0 flex-1 truncate font-medium text-sm">{p.name}</bdi>
                    <Select
                      items={levels.map((l) => ({ value: l.value, label: l.label }))}
                      value={level}
                      disabled={saving !== null}
                      onValueChange={(v) => {
                        if (v !== null && v !== level) onChange(p.userId, v as PersonTrustLevel);
                      }}
                    >
                      <SelectTrigger
                        aria-label={`Requests from ${p.name}`}
                        data-testid="people-trust-level"
                        className="h-11 w-36 shrink-0 sm:h-9"
                      />
                      <SelectContent>
                        {levels.map((l) => (
                          <SelectItem key={l.value} value={l.value}>
                            {l.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <p className="text-muted-foreground text-sm">
        Even with “Go ahead”, your agent never shares your memory, passwords, keys, private files or HR data,
        and it asks you before it writes in a connected service.
      </p>
    </div>
  );
}
