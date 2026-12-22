"use client";
import { ExternalMcpScope, type OcwMcpTarget } from "@ocw/contracts";
import { changesWorkspace, mcpOperationLabels } from "@/lib/external-mcp";

const targetNames: Record<OcwMcpTarget["kind"], string> = {
  agent: "Agent",
  conversation: "Conversation",
  task: "Task",
  saved: "Saved file",
  attachment: "Attachment",
  scope: "Memory scope",
};
export function targetName(target: OcwMcpTarget) {
  return `${targetNames[target.kind]} · ${target.id}`;
}
export { targetNames };
export function McpOperations({
  scopes,
  allowed = ExternalMcpScope.options,
  onChange,
}: {
  scopes: ExternalMcpScope[];
  allowed?: readonly ExternalMcpScope[];
  onChange: (list: ExternalMcpScope[]) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {[false, true].map((write) => {
        const available = allowed.filter((s) => changesWorkspace.has(s) === write);
        if (!available.length) return null;
        return (
          <fieldset key={String(write)} className="min-w-0">
            <legend className="font-medium text-sm">{write ? "Actions" : "Read access"}</legend>
            {available.map((scope) => (
              <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-9" key={scope}>
                <input
                  className="size-4 shrink-0 accent-primary"
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(e) =>
                    onChange(e.currentTarget.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))
                  }
                />
                {mcpOperationLabels[scope]}
              </label>
            ))}
          </fieldset>
        );
      })}
    </div>
  );
}
