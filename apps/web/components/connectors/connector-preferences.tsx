"use client";
import { type BotConnectorSetup, type ConnectorApprovalSetting, ConnectorPreference } from "@ocw/contracts";
import { useId } from "react";
import { toast } from "sonner";
import { shortToolName } from "@/components/approvals/tool-call-view";
import { isApiError } from "@/lib/api";
import { useConnectorApproval } from "@/lib/bot-connector-queries";

export function ConnectorPreferenceRow({
  item,
  busy,
  onChange,
}: {
  item: ConnectorApprovalSetting;
  busy: boolean;
  onChange: (preference: ConnectorPreference) => void;
}) {
  const id = useId();
  const tool = shortToolName(item.tool);
  const unavailable = item.locked || (item.preference === "allow" && !item.mayAllow);
  const hint = item.locked
    ? "Your organization requires approval."
    : item.asksByDefault
      ? "Asks by default."
      : "Follows the workspace rule by default.";
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-3">
      <div className="min-w-0 flex-1 basis-36">
        <label htmlFor={id} className="block font-medium text-sm [overflow-wrap:anywhere]">
          {tool}
        </label>
        <p id={`${id}-help`} className="mt-0.5 text-xs leading-4 text-muted-foreground">
          {hint}
        </p>
      </div>
      <select
        id={id}
        aria-describedby={`${id}-help`}
        data-testid="connector-approval-choice"
        className="min-h-11 max-w-full rounded-md border bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-70 lg:min-h-9"
        value={unavailable ? "default" : item.preference}
        disabled={item.locked || busy}
        onChange={(e) => onChange(ConnectorPreference.parse(e.currentTarget.value))}
      >
        <option value="default">
          {item.locked ? "Approval required" : item.asksByDefault ? "Default · Ask" : "Default"}
        </option>
        <option value="ask">Ask every time</option>
        {item.mayAllow ? <option value="allow">Allow repeats</option> : null}
      </select>
    </div>
  );
}
export function ConnectorPreferences({ setup }: { setup: BotConnectorSetup }) {
  const save = useConnectorApproval(setup.agentId, setup.server.id);
  const items = setup.preferences ?? [];
  if (!items.length) return null;
  return (
    <div className="mt-3" data-testid="connector-preferences">
      <h4 className="font-medium text-sm">When your agent asks</h4>
      <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
        Changes save immediately. Only calls you have approved with the same account and values can repeat.
        Outside content and sensitive actions always require review.
      </p>
      <div className="mt-1 divide-y">
        {items.map((item) => (
          <ConnectorPreferenceRow
            key={item.tool}
            item={item}
            busy={save.isPending}
            onChange={(preference) =>
              save.mutate(
                { tool: item.tool, version: item.version, preference },
                {
                  onSuccess: () => toast.success("Approval preference saved"),
                  onError: (err) =>
                    toast.error(
                      isApiError(err, 409)
                        ? "This choice changed. Check the latest rule and try again."
                        : "Couldn’t save this preference. Check the rule and try again.",
                    ),
                },
              )
            }
          />
        ))}
      </div>
    </div>
  );
}
