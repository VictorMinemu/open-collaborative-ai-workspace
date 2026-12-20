"use client";

import { ScheduledToolChoices } from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { shortToolName } from "@/components/approvals/tool-call-view";
import { SheetSection } from "@/components/bots/bot-form";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";

interface Selection {
  selected: string[];
  onChange: (tools: string[]) => void;
}

export function ScheduleToolOptions({
  tools,
  selected,
  onChange,
}: Selection & { tools: ScheduledToolChoices["tools"] }) {
  return (
    <fieldset data-testid="scheduled-tool-choices" className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">Let this task use these tools without asking</legend>
      <p className="text-[13px] leading-5 text-muted-foreground">
        Choose up to 20. Each run checks your access. Outside content, new recipients and sensitive changes
        still need review.
      </p>
      <div className="max-h-64 divide-y overflow-y-auto rounded-lg border px-3">
        {tools.map(({ tool, connector }) => {
          const checked = selected.includes(tool);
          return (
            <label
              key={tool}
              className="flex min-h-11 cursor-pointer items-center gap-3 py-2 text-sm has-disabled:opacity-50"
            >
              <input
                type="checkbox"
                data-testid="schedule-tool"
                className="size-4 shrink-0 accent-primary"
                value={tool}
                checked={checked}
                disabled={!checked && selected.length >= 20}
                onChange={(e) =>
                  onChange(
                    e.currentTarget.checked ? [...selected, tool] : selected.filter((name) => name !== tool),
                  )
                }
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{shortToolName(tool)}</span>{" "}
                <span className="text-xs text-muted-foreground">{connector}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function ScheduledTools({
  agentId,
  previous,
  selected,
  onChange,
}: {
  agentId: string;
  previous?: string[] | undefined;
  selected?: string[] | undefined;
  onChange: Selection["onChange"];
}) {
  const q = useQuery({
    queryKey: ["approvals", "schedule-tools", agentId],
    queryFn: ({ signal }) =>
      api.get(`/api/v1/automations/tool-choices?agentId=${encodeURIComponent(agentId)}`, {
        schema: ScheduledToolChoices,
        signal,
      }),
    retry: false,
  });
  if (!previous?.length && q.data?.tools.length === 0 && !selected?.length) return null;
  const stale = selected?.some((name) => !q.data?.tools.some((t) => t.tool === name));
  return (
    <SheetSection title="Tool permissions">
      <div className="grid min-w-0 gap-3">
        {previous?.length ? (
          <p className="text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
            Currently approved for this task — {previous.map(shortToolName).join(", ")}. Saving an edit clears
            these permissions unless you select the tools again.
          </p>
        ) : null}
        {q.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            Checking available tools…
          </p>
        ) : q.isError ? (
          <div className="text-sm">
            Couldn’t load tools.{" "}
            <Button type="button" size="sm" variant="outline" onClick={() => void q.refetch()}>
              Retry
            </Button>
          </div>
        ) : q.data.tools.length ? (
          <ScheduleToolOptions tools={q.data.tools} selected={selected ?? []} onChange={onChange} />
        ) : null}
        {stale && !q.isPending ? (
          <p role="alert" className="text-sm text-destructive">
            A selected tool is unavailable. Clear the choices and select again.
          </p>
        ) : null}
        {previous?.length || selected?.length ? (
          <Button
            type="button"
            className="max-lg:min-h-11 justify-self-start"
            variant="outline"
            size="sm"
            disabled={selected?.length === 0}
            onClick={() => onChange([])}
          >
            {selected?.length === 0 ? "Permissions will be cleared" : "Clear tool permissions"}
          </Button>
        ) : null}
      </div>
    </SheetSection>
  );
}
