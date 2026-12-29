"use client";

import type { WorkspaceMcpStatus as View } from "@ocw/contracts";
import { Blocks } from "lucide-react";
import { useRef, useState } from "react";
import { mcpOperationLabels as descriptions } from "@/lib/external-mcp";
import { ControlChip, ControlSurface, useSheetSurface } from "./control-surface";

export function WorkspaceMcpStatus({ view }: { view: View | undefined }) {
  const [open, setOpen] = useState(false);
  const sheet = useSheetSurface();
  const details = useRef<HTMLElement>(null);
  if (!view) return null;
  const trigger = (
    <ControlChip
      data-testid="workspace-tools"
      aria-label="Tandem tools"
      data-state={view.status}
      className="h-full shrink-0 justify-center gap-1 rounded-md px-1 text-xs max-sm:min-h-11 max-sm:min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Blocks aria-hidden className="size-3.5" />
      <span className="max-sm:sr-only">Tandem tools</span>
    </ControlChip>
  );
  return (
    <ControlSurface
      trigger={trigger}
      title="Tandem tools"
      testId="workspace-tools-details"
      open={open}
      initialFocus={details}
      onOpenChange={setOpen}
      className="w-72 max-w-[calc(100vw-1rem)]"
    >
      <section
        ref={details}
        tabIndex={-1}
        aria-label="Tool availability"
        aria-live="polite"
        className="grid gap-1 rounded-md p-2 text-[13px] focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
      >
        {view.status === "available" ? (
          <>
            <p className="font-medium">
              {sheet ? null : "Tandem tools · "}
              {view.operations.length} {view.operations.length === 1 ? "operation" : "operations"}
            </p>
            <p className="text-muted-foreground">Available for your current prompt</p>
          </>
        ) : (
          <>
            {sheet ? null : <p className="font-medium">Tandem tools</p>}
            <p>
              {view.status === "unsupported"
                ? "Update the runtime to use Tandem tools."
                : "These tools are unavailable for this session."}
            </p>
          </>
        )}
      </section>
      {view.status === "available" ? (
        <ul aria-label="Available operations" className="grid gap-1 px-2 pb-2 text-[13px]">
          {view.operations.map((operation) => (
            <li key={operation}>{descriptions[operation]}</li>
          ))}
        </ul>
      ) : null}
    </ControlSurface>
  );
}
