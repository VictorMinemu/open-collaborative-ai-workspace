"use client";
import type { GrowthOrganizeResult, MemoryFile, memorySplitPreview } from "@ocw/contracts";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isApiError } from "@/lib/api";
import { useOrganizeMemory } from "@/lib/memory-queries";

type Move = NonNullable<ReturnType<typeof memorySplitPreview>>;
type Preview = Extract<GrowthOrganizeResult, { kind: "preview" }>;

function PreviewPart({ label, text }: { label: string; text: string }) {
  return (
    <div
      role="region"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to scroll each read-only preview independently.
      tabIndex={0}
      className="scrollbar-thin max-h-[calc(12rem+2px)] overflow-y-auto rounded-md border bg-muted px-3 py-4 [@media(max-height:640px)]:max-h-[calc(8rem+2px)] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <pre className="whitespace-pre-wrap text-xs leading-4 [overflow-wrap:anywhere]">{text}</pre>
    </div>
  );
}

export function SplitPreview({ preview, destination }: { preview: Move; destination?: string }) {
  return (
    <div className="grid min-h-0 gap-3 overflow-y-auto py-1 text-sm">
      <section className="min-w-0">
        <h3 className="mb-2 font-medium">Main memory</h3>
        <PreviewPart label="Main memory preview" text={preview.head} />
      </section>
      <section className="min-w-0">
        <h3 className="mb-2 font-medium [overflow-wrap:anywhere]">
          {destination ?? "Topics"} · {preview.movedBytes.toLocaleString("en-US")} bytes
        </h3>
        <PreviewPart label="Topic preview" text={preview.rest} />
      </section>
    </div>
  );
}

/** The host keeps open state with the active draft across editor remounts. */
export function PreviewButton({
  preview,
  open,
  setOpen,
}: {
  preview: Move;
  open: boolean;
  setOpen: (value: boolean) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        size="sm"
        className="max-lg:h-11"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        Preview move
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent finalFocus={trigger} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Preview move</DialogTitle>
            <DialogDescription>The rest will move to Topics when you save.</DialogDescription>
          </DialogHeader>
          <SplitPreview preview={preview} />
          <Button className="justify-self-end max-lg:h-11" variant="outline" onClick={() => setOpen(false)}>
            Back to editing
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function OrganizePreview({
  plan,
  busy,
  confirm,
}: {
  plan: Preview;
  busy: boolean;
  confirm: () => void;
}) {
  return (
    <>
      <SplitPreview
        preview={{
          head: plan.head,
          rest: plan.spill.content,
          movedBytes: new TextEncoder().encode(plan.spill.content).length,
        }}
        destination={plan.spill.path}
      />
      <Button className="justify-self-end max-lg:h-11" onClick={confirm} disabled={busy}>
        {plan.shared ? "Request approval" : "Organize"}
      </Button>
    </>
  );
}

export function LegacyOverflow({ file, allowed }: { file: MemoryFile; allowed: boolean }) {
  const operation = useOrganizeMemory(file.id);
  const [open, setOpen] = useState(false);
  const result = operation.data;
  const dismiss = () => {
    setOpen(false);
    operation.reset();
  };
  const error = operation.error;
  return (
    <div className="mb-4 grid gap-2 rounded-md border p-3 text-sm">
      <p>This file exceeds the chat limit. You can still read all of it here.</p>
      {allowed && (
        <Button
          className="justify-self-start max-lg:h-11"
          variant="outline"
          onClick={() => {
            setOpen(true);
            operation.mutate({ action: "preview", expectedVersion: file.version });
          }}
        >
          Organize memory
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!value) dismiss();
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Organize memory</DialogTitle>
            <DialogDescription>
              The original stays in History. Review the two parts before continuing.
            </DialogDescription>
          </DialogHeader>
          {operation.isPending && <p role="status">Checking memory…</p>}
          {error && (
            <p role="alert">
              {isApiError(error, 409)
                ? "This change is out of date. Review a new proposal."
                : "Unable to move this text. Check access and space in Topics, then try again."}
            </p>
          )}
          {result?.kind === "preview" && (
            <OrganizePreview
              plan={result}
              busy={operation.isPending}
              confirm={() =>
                operation.mutate(
                  {
                    action: "confirm",
                    digest: result.digest,
                    expectedVersion: result.expectedVersion,
                  },
                  {
                    onSuccess: (saved) => {
                      if (saved.kind === "proposed")
                        toast.success("Requested approval. No files have changed.");
                      if (saved.kind === "saved") toast.success("Organized memory.");
                      dismiss();
                    },
                  },
                )
              }
            />
          )}
          <Button className="justify-self-start max-lg:h-11" variant="outline" onClick={dismiss}>
            Cancel
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
