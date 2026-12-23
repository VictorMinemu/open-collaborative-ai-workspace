"use client";
import {
  ConnectorNotes,
  type ConnectorSheet,
  PersonalRuleBulkAnswer,
  ToolApprovalPolicy,
  type ToolModeRow,
} from "@ocw/contracts";
import { Building2, Check, Pencil, UserRound, UsersRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { ToolDisclosure, useToolSearch } from "@/components/mcp/tool-disclosure";
import { buildTree } from "@/components/organization/unit-meta";
import { PolicyRuleDialog } from "@/components/settings/policy-rule-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import { scopeOptions, useApprovalPolicyAccess, useApprovalPolicyPage } from "@/lib/approval-policy-queries";
import { connectorUrl, useRefreshSheet } from "@/lib/connector-sheet-queries";
import { useUnits } from "@/lib/org-queries";

const policies = "/api/v1/tool-approval-policies";
const groups = [
  ["always", "Always asks"],
  ["when_tainted", "Asks after outside content"],
  ["never", "Doesn't ask"],
] as const;
export function modeOptions(inherited: ToolModeRow["effective"]) {
  const items = [{ value: "inherit", label: "Use the rules" }];
  if (inherited === "never") items.push({ value: "when_tainted", label: "Ask me after outside content" });
  if (inherited !== "always") items.push({ value: "always", label: "Always ask me first" });
  return items;
}

function RuleEditor({ tool, name, service }: { tool: string; name: string; service: string }) {
  const access = useApprovalPolicyAccess();
  const units = useUnits();
  const refresh = useRefreshSheet();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const scopes = access.data ? scopeOptions(access.data, buildTree(units.data?.units ?? []).ordered) : [];
  const scope = chosen ?? scopes[0]?.value ?? null;
  const page = useApprovalPolicyPage(open ? scope : null);
  if (!scope) return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid="rule-edit"
        className="max-lg:min-h-11"
        ref={button}
        onClick={() => setOpen((v) => !v)}
      >
        <Pencil />
        Edit
      </Button>
      {open ? (
        <div className="basis-full rounded-lg bg-muted/40 p-3">
          <fieldset className="flex flex-wrap items-center gap-3">
            <legend className="mb-2 text-muted-foreground text-xs">Apply a rule for</legend>
            {scopes.map((s) => (
              <label className="flex min-h-9 items-center gap-2 max-lg:min-h-11" key={s.value}>
                <input
                  type="radio"
                  name={"scope-" + tool}
                  className="accent-primary"
                  checked={scope === s.value}
                  onChange={() => setChosen(s.value)}
                />
                {s.value === "org" ? "Company" : s.label}
              </label>
            ))}
          </fieldset>
          {page.isError ? <p role="alert">Couldn't load these rules.</p> : null}
          {page.data ? (
            <SharedRuleDialog
              tool={tool}
              name={name}
              service={service}
              page={page.data}
              refresh={() => void refresh()}
              reload={page.refetch}
              cancel={() => setOpen(false)}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function SharedRuleDialog({
  tool,
  name,
  service,
  page,
  refresh,
  reload,
  cancel,
}: {
  tool: string;
  name: string;
  service: string;
  page: NonNullable<ReturnType<typeof useApprovalPolicyPage>["data"]>;
  refresh: () => void;
  reload: ReturnType<typeof useApprovalPolicyPage>["refetch"];
  cancel: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div className="mt-2 flex gap-2">
      <Button ref={trigger} className="max-lg:h-11" size="sm" onClick={() => setEditing(true)}>
        Edit rule
      </Button>
      <Button size="sm" className="max-lg:h-11" variant="outline" onClick={cancel}>
        Cancel
      </Button>
      <PolicyRuleDialog
        target={editing ? { pattern: tool, title: name, sourceName: service } : null}
        page={page}
        finalFocus={trigger}
        onClose={() => setEditing(false)}
        onDone={(message) => {
          toast.success(message + " for " + name + ".");
          refresh();
          cancel();
        }}
        onReload={reload}
      />
    </div>
  );
}

function ToolRule({ row, name, service }: { row: ToolModeRow; name: string; service: string }) {
  const { tool, origin, personalRule } = row;
  const refresh = useRefreshSheet();
  const [pending, setPending] = useState(false);
  const options = modeOptions(row.inherited);
  const controlId = "rule-" + tool;
  async function change(value: string) {
    if (pending) return;
    setPending(true);
    try {
      if (value === "inherit") {
        if (personalRule)
          await api.del(policies + "/" + personalRule.id + "?expectedVersion=" + personalRule.version);
      } else if (personalRule)
        await api.patch(policies + "/" + personalRule.id, {
          body: { expectedVersion: personalRule.version, mode: value },
          schema: ToolApprovalPolicy,
        });
      else
        await api.post(policies, {
          body: { scope: "me", toolPattern: tool, mode: value, approverKind: "requester" },
          schema: ToolApprovalPolicy,
        });
      toast.success(
        value === "inherit"
          ? "Back to the rules for " + name + "."
          : name +
              (value === "always" ? " will always ask you first." : " will ask you after outside content."),
      );
      await refresh();
      requestAnimationFrame(() => document.getElementById(controlId)?.focus());
    } catch {
      toast.error("Couldn't change the rule. Try again.");
    } finally {
      setPending(false);
    }
  }
  return (
    <li
      data-testid="tool-mode-row"
      data-tool={tool}
      data-mode={row.effective}
      data-origin={origin.kind}
      className="flex min-h-11 flex-wrap items-center gap-2 px-4 py-2 text-[13px]"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 max-sm:basis-full">
        <span className="break-all font-mono">{name}</span>
        {origin.kind === "none" ? (
          <span className="text-muted-foreground text-xs">No rule</span>
        ) : (
          <Badge variant="outline">
            {origin.kind === "user" ? (
              <>
                <UserRound />
                You
              </>
            ) : origin.kind === "unit" ? (
              <>
                <UsersRound />
                {origin.unitName}
              </>
            ) : (
              <>
                <Building2 />
                Company
              </>
            )}
          </Badge>
        )}
      </div>
      {row.inherited === "always" && !personalRule ? (
        <span className="text-muted-foreground text-xs">Already asks</span>
      ) : (
        <Select
          items={options}
          disabled={pending}
          value={row.personal ?? "inherit"}
          onValueChange={(v) => {
            if (v) void change(v);
          }}
        >
          <SelectTrigger
            id={controlId}
            aria-label={"Your approval rule for " + name}
            data-testid="personal-rule"
            className="h-8 w-full max-lg:h-11 sm:w-60"
          />
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {row.canEdit ? <RuleEditor tool={tool} name={name} service={service} /> : null}
    </li>
  );
}

export function ApprovalModesSection({ sheet }: { sheet: ConnectorSheet }) {
  const [pending, setPending] = useState(false);
  const refresh = useRefreshSheet();
  const byTool = new Map(sheet.tools.map((t) => [t.tool, t]));
  const { search, results, filtering } = useToolSearch(
    sheet.modes,
    `${sheet.server.name} approval`,
    (row) => {
      const tool = byTool.get(row.tool);
      return [tool?.name ?? row.tool, tool?.description].join(" ");
    },
  );
  async function bulk() {
    setPending(true);
    try {
      const { changed } = await api.post(policies + "/me/bulk", {
        body: { serverId: sheet.server.id, mode: "always", filter: "changes_data" },
        schema: PersonalRuleBulkAnswer,
      });
      await refresh();
      toast.success(
        "Your agents now ask you before " + changed + " more " + (changed === 1 ? "tool." : "tools."),
      );
    } catch {
      toast.error("Couldn't change the rule. Try again.");
    } finally {
      setPending(false);
    }
  }
  const askForChanges =
    !filtering && sheet.tools.some((t) => !t.readOnly || t.destructive) ? (
      <Button
        size="sm"
        variant="ghost"
        className="h-auto max-w-full w-fit whitespace-normal text-start max-lg:min-h-11"
        onClick={() => void bulk()}
        disabled={pending}
      >
        Ask me first for every tool that changes data
      </Button>
    ) : null;
  return (
    <section
      id="asks"
      aria-labelledby="asks-title"
      className="grid scroll-mt-4 gap-3"
      data-testid="connector-asks"
    >
      <h2 tabIndex={-1} id="asks-title" className="font-semibold text-[15px]">
        Asks before / Does alone
      </h2>
      <p className="text-[13px] text-muted-foreground">
        What your agents do with {sheet.server.name} on their own, and when they ask you first.
      </p>
      {sheet.modes.length ? (
        <ToolDisclosure
          label={`Approval rules · ${sheet.modes.length} ${sheet.modes.length === 1 ? "tool" : "tools"}`}
        >
          {search}
          {askForChanges}
          <div className="grid gap-3 p-3 empty:hidden">
            {groups.map(([mode, title]) => {
              const rows = results.filter((r) => r.effective === mode);
              return rows.length ? (
                <div className="grid gap-1.5" key={mode}>
                  <h3 className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
                    {title} · {rows.length}
                  </h3>
                  <ul className="divide-y">
                    {rows.map((r) => (
                      <ToolRule
                        key={r.tool}
                        name={byTool.get(r.tool)?.name ?? r.tool}
                        row={r}
                        service={sheet.server.name}
                      />
                    ))}
                  </ul>
                </div>
              ) : null;
            })}
          </div>
        </ToolDisclosure>
      ) : (
        askForChanges
      )}
      {sheet.personalRuleCounts ? (
        <p className="text-muted-foreground text-xs">
          {sheet.personalRuleCounts} {sheet.personalRuleCounts === 1 ? "person asks" : "people ask"} first for
          some tools on their own.
        </p>
      ) : null}
    </section>
  );
}

export function noteProblem(e: unknown) {
  switch (isApiError(e) ? e.code : "") {
    case "notes_secret":
      return "Notes can't contain passwords or keys. Remove it and save again.";
    case "notes_too_long":
      return "Notes can be up to 2 KB.";
    case "version_conflict":
      return "These notes changed in another window.";
    default:
      return "Couldn't save your notes. Try again.";
  }
}
export function AgentNotesSection({
  sheet,
  reload,
}: {
  sheet: ConnectorSheet;
  reload: () => Promise<ConnectorSheet | undefined>;
}) {
  const [baseline, setBaseline] = useState(sheet.notes);
  const [text, setText] = useState(sheet.notes?.text ?? "");
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const dirty = text !== (baseline?.text ?? "");
  const size = new TextEncoder().encode(text).length;
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);
  async function load() {
    const newest = await reload();
    if (!newest) return;
    setBaseline(newest.notes);
    setText(newest.notes?.text ?? "");
    setError(null);
  }
  async function save() {
    setPending(true);
    try {
      const next = await api.put(connectorUrl(sheet.server.id) + "/notes", {
        body: { text, ifVersion: baseline?.version ?? 0 },
        schema: ConnectorNotes,
      });
      setBaseline(next);
      setSaved(true);
      setError(null);
      await reload();
    } catch (e) {
      setError(e);
    } finally {
      setPending(false);
    }
  }
  return (
    <section
      id="notes"
      aria-labelledby="notes-title"
      className="grid scroll-mt-4 gap-2"
      data-testid="connector-notes"
    >
      <h2 id="notes-title" tabIndex={-1} className="font-semibold text-[15px]">
        <label htmlFor="connector-notes-input">Notes for the agent</label>
      </h2>
      <Textarea
        rows={4}
        id="connector-notes-input"
        aria-describedby="notes-hint"
        className="max-lg:text-base"
        placeholder={"Use " + sheet.server.name + " for work mail. Never send on weekends."}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
          setSaved(false);
        }}
      />
      <div className="flex items-start justify-between gap-3 text-muted-foreground text-xs">
        <p id="notes-hint">
          Your agents read these when they use {sheet.server.name} in your private chats. They stay out of
          channels and shared chats.
        </p>
        {size >= 1800 ? <span className="shrink-0 tabular-nums">{size}/2048 bytes</span> : null}
      </div>
      {error || size > 2048 ? (
        <p
          role="alert"
          className="text-destructive text-sm"
          data-testid={
            isApiError(error) && error.code === "notes_secret" ? "connector-notes-secret" : undefined
          }
        >
          {size > 2048 ? "Notes can be up to 2 KB." : noteProblem(error)}
          {isApiError(error, 409) ? (
            <Button size="sm" variant="link" onClick={() => void load()}>
              Load the newest
            </Button>
          ) : null}
        </p>
      ) : null}
      {saved && !dirty ? (
        <span className="inline-flex h-8 items-center gap-1 text-muted-foreground text-xs" role="status">
          <Check className="size-4" />
          Saved
        </span>
      ) : (
        <Button
          size="sm"
          className="w-fit max-lg:h-11"
          onClick={() => void save()}
          disabled={pending || !dirty || size > 2048}
          data-testid="connector-notes-save"
        >
          {pending ? "Saving…" : "Save notes"}
        </Button>
      )}
    </section>
  );
}
