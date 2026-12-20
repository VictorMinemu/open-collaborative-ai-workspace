"use client";
import { type GrowthExample, GrowthExampleSet, type GrowthExamplesUpdate } from "@ocw/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isApiError } from "@/lib/api";
import { useGrowthExamples } from "@/lib/growth-example-queries";

type Problem = "changed" | "unsafe" | "offline" | null;
type Draft = GrowthExampleSet & { version?: number | undefined };
interface Props {
  saved: GrowthExampleSet;
  version?: number | undefined;
  shared: boolean;
  busy: boolean;
  failure: Problem;
  onSave: (update: GrowthExamplesUpdate) => Promise<boolean>;
  onReload: () => void;
}
const area =
  "min-h-16 w-full rounded-md border bg-background px-3 py-2 text-sm font-normal focus-visible:outline-2 focus-visible:outline-ring";
const tap = "max-lg:min-h-11";
const lines = (s: string[]) => s.map((v) => v.trim()).filter(Boolean);
export function ExamplesForm({ saved, version, shared, busy, failure, onSave, onReload }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const state = draft ?? { ...saved, version };
  const examples = state.examples;
  const changed = failure === "changed" || state.revision !== saved.revision || state.version !== version;
  const parsed = GrowthExampleSet.safeParse({
    revision: state.revision,
    examples: examples.map((r) => ({ ...r, required: lines(r.required), forbidden: lines(r.forbidden) })),
  });
  const update = (rows: GrowthExample[]) => setDraft({ ...state, examples: rows });
  const add = () =>
    update([...examples, { id: crypto.randomUUID(), label: "", prompt: "", required: [], forbidden: [] }]);
  const edit = (id: string, patch: Partial<GrowthExample>) =>
    update(examples.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const cancel = () => {
    setDraft(null);
    onReload();
  };
  const save = async () => {
    if (!parsed.success || busy || changed || !draft) return;
    if (await onSave({ expectedVersion: state.revision, examples: parsed.data.examples })) setDraft(null);
  };
  return (
    <section
      aria-label="Saved examples"
      className="mx-4 my-4 min-w-0 max-w-3xl shrink-0 space-y-4 border-t pt-5 pb-6 text-sm sm:mx-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium text-base">
          Saved examples{" "}
          <span className="ml-1 text-muted-foreground text-xs tabular-nums">{examples.length} of 8</span>
        </h2>
        <Button
          type="button"
          variant="outline"
          className={tap}
          disabled={busy || examples.length >= 8}
          onClick={add}
        >
          Add example
        </Button>
      </div>
      <p className="text-muted-foreground">
        {shared
          ? "This skill’s owner and maintainers can see and edit these examples."
          : "Only you can see and edit these examples."}{" "}
        The model receives each prompt. The workspace checks the answers against your words.
      </p>
      {!examples.length ? (
        <p>Save an example to enable a comparison of the current and proposed versions.</p>
      ) : null}
      {examples.length === 8 ? (
        <p className="text-muted-foreground text-xs">Remove an example to add another.</p>
      ) : null}
      {examples.map((row, index) => (
        <fieldset key={row.id} disabled={busy} className="min-w-0 space-y-3 rounded-lg border p-3">
          <legend className="px-1 text-muted-foreground text-xs">Example {index + 1}</legend>
          <label className="grid gap-1" htmlFor={`example-label-${row.id}`}>
            Label
            <Input
              id={`example-label-${row.id}`}
              value={row.label}
              maxLength={100}
              className={tap}
              onChange={(e) => edit(row.id, { label: e.target.value })}
            />
          </label>
          <label className="grid gap-1">
            Prompt
            <textarea
              className={area}
              rows={3}
              value={row.prompt}
              onChange={(e) => edit(row.id, { prompt: e.target.value })}
            />
          </label>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">
              Required words
              <textarea
                className={area}
                rows={2}
                value={row.required.join("\n")}
                onChange={(e) => edit(row.id, { required: e.target.value.split("\n") })}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              Forbidden words
              <textarea
                className={area}
                rows={2}
                value={row.forbidden.join("\n")}
                onChange={(e) => edit(row.id, { forbidden: e.target.value.split("\n") })}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs">Use 1–8 literal checks, one phrase per line.</p>
            <Button
              type="button"
              variant="ghost"
              aria-label={`Remove example ${index + 1}`}
              className={tap}
              onClick={() => update(examples.filter((r) => r !== row))}
            >
              Remove
            </Button>
          </div>
        </fieldset>
      ))}
      <div aria-live="polite" className="text-sm">
        {changed ? (
          <p>
            These examples or the skill version changed. Your edits are still here. Load the latest set to
            discard them.
          </p>
        ) : failure === "offline" ? (
          <p>Could not save. Your edits are still here. Try again.</p>
        ) : failure === "unsafe" ? (
          <p>Remove sensitive or executable text before saving.</p>
        ) : !parsed.success ? (
          <p>
            Enter a label, a prompt of up to 2 KiB and 1–8 distinct literal checks of up to 128 characters.
            Remove conflicting checks.
          </p>
        ) : null}
      </div>
      {examples.length || draft ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            className={tap}
            disabled={!draft || changed || busy || !parsed.success}
            onClick={() => void save()}
          >
            {busy ? "Saving…" : "Save examples"}
          </Button>
          <Button type="button" className={tap} variant="outline" onClick={cancel} disabled={busy}>
            Cancel
          </Button>
          {changed ? (
            <Button type="button" className={tap} variant="ghost" onClick={cancel} disabled={busy}>
              Load latest
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function GrowthExamples({
  skillId,
  viewerKey,
  shared,
  version,
}: {
  skillId: string;
  viewerKey: string;
  shared: boolean;
  version?: number | undefined;
}) {
  const { query, save } = useGrowthExamples(skillId, viewerKey);
  const denied = (error: unknown) => isApiError(error, 403) || isApiError(error, 404);
  if (denied(query.error) || denied(save.error)) return null;
  if (!query.data)
    return query.isError ? (
      <Button variant="outline" className="mx-4 my-3 self-start" onClick={() => void query.refetch()}>
        Retry saved examples
      </Button>
    ) : null;
  const failure = save.isError
    ? isApiError(save.error, 409)
      ? "changed"
      : isApiError(save.error, 400)
        ? "unsafe"
        : "offline"
    : null;
  return (
    <ExamplesForm
      shared={shared}
      saved={query.data}
      version={version}
      busy={save.isPending}
      failure={failure}
      onSave={async (update) => {
        try {
          await save.mutateAsync(update);
          toast.success("Examples saved.");
          return true;
        } catch {
          return false;
        }
      }}
      onReload={() => {
        save.reset();
        void query.refetch();
      }}
    />
  );
}
