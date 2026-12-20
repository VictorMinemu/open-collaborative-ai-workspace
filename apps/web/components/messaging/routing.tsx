"use client";
import {
  Id,
  MessagingPreviewResult,
  type MessagingProfile,
  MessagingRouting,
  type MessagingRule,
  messagingControl,
} from "@ocw/contracts";
import { ArrowDown, ArrowUp, Route, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import {
  accountPath,
  actionClass,
  bodyClass,
  Failure,
  fieldClass,
  Loading,
  note,
  rowClass,
  sectionClass,
  selectClass,
  useAction,
  usePrivateQuery,
} from "./private";

type Kind = MessagingRule["kind"];
export const priority = { pin: 1, owner: 2, keyword: 3, menu: 3, default: 4 };
const order = [
  "Pinned contact",
  "Contact owner",
  "Exact keyword or explicit menu choice",
  "Default, otherwise a person",
] as const;
export function RoutingPriority() {
  return (
    <ol aria-label="Routing priority" className="grid gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
      {order.map((item, index) => (
        <li key={item} className="flex items-center gap-3">
          <span
            aria-hidden
            className="grid size-6 shrink-0 place-items-center rounded-full border bg-background font-medium text-xs tabular-nums"
          >
            {index + 1}
          </span>
          {item}
        </li>
      ))}
    </ol>
  );
}
const names = {
  pin: "Pinned contact",
  owner: "Contact owner",
  keyword: "Exact keyword",
  menu: "Menu choice",
  default: "Default",
};
const matchText = (s: string) => s.normalize("NFKC").trim().toLowerCase();
function sorted(rules: MessagingRule[]) {
  return [...rules]
    .sort((a, b) => priority[a.kind] - priority[b.kind] || a.priority - b.priority)
    .map((r, i) => ({ ...r, priority: i + 1 }));
}
export function moveRule(rules: MessagingRule[], index: number, by: -1 | 1) {
  const before = rules[index],
    after = rules[index + by];
  if (!before || !after || priority[before.kind] !== priority[after.kind]) return rules;
  const copy = [...rules];
  copy[index] = after;
  copy[index + by] = before;
  return copy.map((r, i) => ({ ...r, priority: i + 1 }));
}
export function routeError(rules: MessagingRule[], eligible: string[]) {
  const seen = new Set<string>();
  for (const r of rules) {
    const v = matchText(r.match);
    if (!eligible.includes(r.profileId)) return "Choose an approved profile with current pricing.";
    if (r.kind === "pin" || r.kind === "owner") {
      if (!Id.safeParse(v).success || (r.kind === "owner" && !r.userId))
        return "Choose a contact and an eligible owner.";
    } else if (r.kind !== "default" && (!v || v.length > 48 || messagingControl(v)))
      return "Use an exact choice of 1–48 characters. Contact control words are reserved.";
    if (r.kind === "menu" && !/^[1-9]\d?$/.test(v)) return "Use a menu choice from 1 to 99.";
    const key = `${priority[r.kind]}:${v}`;
    if (seen.has(key)) return "Remove duplicate choices within the same priority.";
    seen.add(key);
  }
  return null;
}
function Rules({
  account,
  data,
  profiles,
  refresh,
}: EditorProps & { data: MessagingRouting; profiles: MessagingProfile[] }) {
  const [draft, setDraft] = useState<{ revision: number; rules: MessagingRule[] }>();
  const [preview, setPreview] = useState(false),
    [result, setResult] = useState("");
  const [kind, setKind] = useState<Kind>("keyword");
  const action = useAction(),
    check = useAction();
  const url = `${accountPath(account.id)}/routing`;
  const rules = draft?.rules ?? sorted(data.rules);
  const active = profiles.filter((p) => data.eligible.includes(p.id));
  const stale = data.revision !== account.revision || (!!draft && draft.revision !== data.revision);
  const error = routeError(rules, data.eligible);
  const body = { expectedRevision: draft?.revision ?? data.revision, rules };
  const update = (next: MessagingRule[]) => {
    setResult("");
    check.cancel();
    setDraft({ revision: draft?.revision ?? data.revision, rules: next });
  };
  const edit = (index: number, patch: Partial<MessagingRule>) =>
    update(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const contacts = data.contacts.map((c) => (
    <option key={c.id} value={c.id}>
      {c.label}
    </option>
  ));
  const reset = () => {
    setDraft(undefined);
    setResult("");
    setPreview(false);
    refresh();
  };
  return (
    <div className={bodyClass}>
      <RoutingPriority />
      <p className={note}>Existing conversations keep their current bot until an authorized transfer.</p>
      {rules.map((r, i) => {
        const allowed = active.filter(
          (p) => r.kind !== "owner" || data.owners.some((o) => o.profileId === p.id),
        );
        return (
          <fieldset key={r.id} className="grid min-w-0 gap-3 rounded-lg border p-3">
            <legend className="px-1 font-semibold">
              Priority {priority[r.kind]} · {names[r.kind]}
            </legend>
            {r.kind === "pin" || r.kind === "owner" ? (
              <label className={fieldClass}>
                Contact
                <select
                  className={selectClass}
                  value={r.match}
                  onChange={(e) => edit(i, { match: e.target.value })}
                >
                  <option value="">Choose a masked contact</option>
                  {contacts}
                </select>
              </label>
            ) : r.kind === "default" ? null : (
              <label htmlFor={`rule-${r.id}`} className={fieldClass}>
                {names[r.kind]}
                <Input
                  id={`rule-${r.id}`}
                  className="min-h-11"
                  maxLength={48}
                  value={r.match}
                  onChange={(e) => edit(i, { match: e.target.value })}
                />
              </label>
            )}
            <label className={fieldClass}>
              {r.kind === "owner" ? "Owner and public profile" : "Public profile"}
              <select
                className={selectClass}
                value={r.profileId}
                onChange={(e) => {
                  const profileId = e.target.value;
                  edit(i, {
                    profileId,
                    userId:
                      r.kind === "owner"
                        ? (data.owners.find((o) => o.profileId === profileId)?.id ?? null)
                        : null,
                  });
                }}
              >
                <option value="">Choose a profile</option>
                {allowed.map((p) => (
                  <option key={p.id} value={p.id}>
                    {r.kind === "owner" ? `${data.owners.find((o) => o.profileId === p.id)?.name} · ` : ""}
                    {p.scope.name}
                  </option>
                ))}
              </select>
            </label>
            <div className={rowClass}>
              {([-1, 1] as const).map((by) => {
                const other = rules[i + by],
                  Icon = by === -1 ? ArrowUp : ArrowDown;
                return (
                  <Button
                    key={by}
                    className="size-11"
                    variant="outline"
                    disabled={!other || priority[other.kind] !== priority[r.kind]}
                    aria-label={`Move rule ${i + 1} ${by === -1 ? "up" : "down"}`}
                    onClick={() => update(moveRule(rules, i, by))}
                  >
                    <Icon />
                  </Button>
                );
              })}
              <Button
                className={actionClass}
                variant="ghost"
                onClick={() => update(rules.filter((other) => other.id !== r.id))}
              >
                <X />
                Remove
              </Button>
            </div>
          </fieldset>
        );
      })}
      <label className={fieldClass}>
        New rule
        <select className={selectClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          {Object.entries(names).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className={rowClass}>
        <Button
          className={actionClass}
          variant="outline"
          disabled={rules.length >= 100 || !active.length || stale}
          onClick={() =>
            update(
              sorted([
                ...rules,
                {
                  id: crypto.randomUUID(),
                  kind,
                  match: "",
                  priority: rules.length + 1,
                  profileId: "",
                  userId: null,
                },
              ]),
            )
          }
        >
          Add rule
        </Button>
        <Button
          className={actionClass}
          disabled={!!error || stale || !draft || action.busy}
          onClick={() =>
            void action.run((signal) => api.patch(url, { schema: MessagingRouting, body, signal }), reset)
          }
        >
          Save rules
        </Button>
      </div>
      {!active.length && <p className={note}>Approve a public profile before creating rules.</p>}
      {error && <p role="alert">{error}</p>}
      {(stale || action.issue) && <Failure issue={action.issue ?? "changed"} retry={refresh} />}
      {stale && (
        <Button className={actionClass} variant="outline" onClick={reset}>
          Discard draft and reload
        </Button>
      )}
      {preview ? (
        <form
          className={bodyClass}
          autoComplete="off"
          onChange={() => {
            setResult("");
            check.cancel();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            void check.run(
              (signal) =>
                api.post(`${url}/preview`, {
                  schema: MessagingPreviewResult,
                  signal,
                  body: { ...body, text: form.get("sample"), threadId: form.get("contact") || null },
                }),
              (v) => {
                const profile = active.find((p) => p.id === v.profileId);
                setResult(
                  profile && v.kind in names
                    ? `${profile.scope.name} · ${names[v.kind as Kind]}`
                    : "Human queue",
                );
              },
            );
          }}
        >
          <label className={fieldClass}>
            Masked contact
            <select className={selectClass} name="contact">
              <option value="">No contact</option>
              {contacts}
            </select>
          </label>
          <label htmlFor="route-sample" className={fieldClass}>
            Sample text
            <Input id="route-sample" className="min-h-11" name="sample" autoComplete="off" maxLength={4096} />
          </label>
          <p className={note}>Use invented text. This preview sends no message and starts no generation.</p>
          <div className={rowClass}>
            <Button type="submit" className={actionClass} disabled={check.busy || !!error || stale}>
              Preview route
            </Button>
            <Button
              className={actionClass}
              variant="outline"
              onClick={() => {
                check.cancel();
                setPreview(false);
                setResult("");
              }}
            >
              Close preview
            </Button>
          </div>
          {check.issue && <Failure issue={check.issue} retry={refresh} />}
          {result && <p role="status">{result}</p>}
        </form>
      ) : (
        <Button className={actionClass} variant="outline" onClick={() => setPreview(true)}>
          Preview route
        </Button>
      )}
    </div>
  );
}
export function RoutingEditor({
  account,
  profiles,
  refresh,
}: EditorProps & { profiles: MessagingProfile[] }) {
  const { data, issue, reload } = usePrivateQuery(
    account.mode === "shared" ? `${accountPath(account.id)}/routing` : null,
    MessagingRouting,
    12000,
  );
  const optionsRevision = data?.revision;
  useEffect(() => {
    if (optionsRevision !== undefined && optionsRevision < account.revision) reload();
  }, [optionsRevision, account.revision, reload]);
  if (account.mode !== "shared") return null;
  return (
    <section className={sectionClass}>
      <h3 className="flex items-center gap-2 font-semibold text-base">
        <Route size={16} aria-hidden />
        Routing
      </h3>
      {issue ? (
        <Failure issue={issue} retry={reload} />
      ) : data ? (
        <Rules
          account={account}
          profiles={profiles}
          data={data}
          refresh={() => {
            reload();
            refresh();
          }}
        />
      ) : (
        <Loading label="Loading routing rules…" />
      )}
    </section>
  );
}
