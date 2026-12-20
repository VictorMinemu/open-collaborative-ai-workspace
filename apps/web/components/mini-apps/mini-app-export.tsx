"use client";

import type { MiniAppDetails, MiniAppProjection } from "@ocw/contracts";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { LiveMiniApp } from "@/lib/mini-app-mount";
import { audienceLabel } from "./mini-app-list";

type Choice = { id: string; source: MiniAppProjection };
export function exportChoices(allowed: MiniAppDetails["exportable"], sources: MiniAppProjection[]): Choice[] {
  return (allowed ?? []).flatMap(({ id, alias }) => {
    const source = sources.find((c) => c.alias === alias && c.operations.includes("export"));
    return source ? [{ id, source }] : [];
  });
}
export function ExportOptions({
  source,
  fields,
  change,
  month,
  setMonth,
}: {
  source: MiniAppProjection;
  fields: string[];
  change: (fields: string[]) => void;
  month: string;
  setMonth: (month: string) => void;
}) {
  const date = source.fields.find((f) => f.type === "date");
  return (
    <div className="grid min-w-0 gap-3 text-sm">
      <fieldset className="min-w-0 border-b pb-2">
        <legend className="font-medium">Columns</legend>
        {source.fields.map((f) => (
          <label key={f.id} className="flex min-h-11 cursor-pointer items-center gap-2 wrap-anywhere">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={fields.includes(f.id)}
              onChange={(event) =>
                change(event.currentTarget.checked ? [...fields, f.id] : fields.filter((id) => id !== f.id))
              }
            />
            {f.label}
          </label>
        ))}
      </fieldset>
      {date && (
        <label className="grid min-w-0 gap-1">
          Filter by {date.label}
          <input
            type="month"
            className="min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base sm:text-sm"
            value={month}
            onChange={(e) => setMonth(e.currentTarget.value)}
          />
        </label>
      )}
      <p>
        {month ? "Only records in " + month + "." : "All records you can read. App filters do not apply."}
      </p>
      <p className="text-muted-foreground">
        Values that could become formulas start with “Text: ”. Changing access cannot erase a downloaded file.
      </p>
    </div>
  );
}

export function MiniAppExport({
  data,
  live,
  reviewAccess,
}: {
  data: MiniAppDetails;
  live: LiveMiniApp;
  reviewAccess: () => void;
}) {
  const choices = exportChoices(data.exportable, live.snapshot.collections);
  const [open, setOpen] = useState(false);
  const [id, setId] = useState<string>();
  const [fields, setFields] = useState<string[]>([]);
  const [month, setMonth] = useState("");
  const [status, setStatus] = useState<"ready" | "working" | "failed">("ready");
  const pending = useRef<AbortController | undefined>(undefined);
  const current = choices.find((c) => c.id === id) ?? choices[0];
  const download = live.exportCsv;
  if (!current || !download || live.signal.aborted) return null;
  const working = status === "working";
  function select(choice: Choice) {
    setId(choice.id);
    setFields(choice.source.fields.map((f) => f.id));
    setMonth("");
    setStatus("ready");
  }
  function toggle(show: boolean) {
    pending.current?.abort();
    pending.current = undefined;
    if (show && choices[0]) select(choices[0]);
    setOpen(show);
  }
  async function submit(choice: Choice) {
    if (pending.current || !download || live.signal.aborted) return;
    const controller = new AbortController();
    pending.current = controller;
    const date = choice.source.fields.find((f) => f.type === "date");
    setStatus("working");
    try {
      const selected = choice.source.fields.map((f) => f.id).filter((f) => fields.includes(f));
      await download(
        choice.id,
        {
          fields: selected,
          ...(date && month ? { where: [{ field: date.id, op: "month", value: month }] } : {}),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) toggle(false);
    } catch {
      if (!controller.signal.aborted && !live.signal.aborted) setStatus("failed");
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }
  return (
    <Dialog open={open} onOpenChange={toggle}>
      <DialogTrigger render={<Button className="min-h-11" variant="outline" />}>Export CSV</DialogTrigger>
      <DialogContent className="max-h-[92dvh] min-w-0 sm:max-w-md">
        <DialogTitle>Export CSV</DialogTitle>
        <DialogDescription>
          {data.summary.title} · {audienceLabel[data.summary.audience]}
        </DialogDescription>
        <DialogBody className="min-w-0">
          <fieldset className="grid min-w-0 gap-3" disabled={working}>
            {choices.length > 1 ? (
              <label className="grid min-w-0 gap-1 text-sm">
                Collection
                <select
                  className="min-h-11 min-w-0 rounded-md border bg-background px-3"
                  value={current.id}
                  onChange={(e) => {
                    const selected = choices.find((c) => c.id === e.currentTarget.value);
                    if (selected) select(selected);
                  }}
                >
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.source.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="font-medium text-sm">{current.source.label}</p>
            )}
            <ExportOptions
              source={current.source}
              fields={fields}
              change={setFields}
              month={month}
              setMonth={setMonth}
            />
          </fieldset>
          {status === "failed" && (
            <p role="alert" className="mt-3 text-sm">
              This export is unavailable. Start a new export with current access.
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button className="min-h-11" variant="outline" onClick={() => toggle(false)}>
            Cancel
          </Button>
          {status === "failed" && data.summary.canShare && (
            <Button
              className="min-h-11"
              variant="outline"
              onClick={() => {
                toggle(false);
                reviewAccess();
              }}
            >
              Review access
            </Button>
          )}
          <Button
            className="min-h-11"
            disabled={working || !fields.length}
            onClick={() => void submit(current)}
          >
            {working ? "Preparing CSV…" : "Download CSV"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
