"use client";

import type { MiniAppManifest, MiniAppReview, MiniAppTransform } from "@ocw/contracts";
import { Button } from "@/components/ui/button";

export const operationLabels = {
  publish: "Release",
  migration: "Migration",
  recovery: "Recovery",
  public: "Public access",
};
const modes = { shared: "Shared", personal: "Personal", edit_own: "Edit your own" };
const origins = { documents: "App records", board: "Board", submissions: "Private submissions" };

function SchemaDetails({ title, schema }: { title: string; schema: MiniAppManifest | null }) {
  return (
    <details className="min-w-0 rounded-lg border p-3">
      <summary className="cursor-pointer font-medium">{title}</summary>
      {schema ? (
        <div className="grid min-w-0 gap-3 pt-3">
          <p className="wrap-anywhere font-medium">{schema.title}</p>
          {schema.collections.map((c) => (
            <section key={c.id} className="min-w-0 space-y-1">
              <h4 className="font-medium">{c.label}</h4>
              <p>
                {origins[c.source.kind]} · {modes[c.mode]}
              </p>
              <p className="text-muted-foreground">{c.operations.join(", ")}</p>
              {c.fields.map((f) => (
                <p key={f.id} className="wrap-anywhere">
                  {f.label} · {f.type} · {f.required ? "Required" : "Optional"} ·{" "}
                  {f.writable ? "Writable" : "Read only"}
                </p>
              ))}
            </section>
          ))}
          <details>
            <summary className="cursor-pointer">Exact schema and source IDs</summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">
              {JSON.stringify(schema, null, 2)}
            </pre>
          </details>
        </div>
      ) : (
        <p className="pt-3 text-muted-foreground">First release</p>
      )}
    </details>
  );
}

function mappingText(rule: MiniAppTransform) {
  switch (rule.kind) {
    case "convert":
      return "Convert " + rule.field + " to " + rule.to;
    case "rename":
      return "Move " + rule.from + " to " + rule.to;
    case "default":
      return "Default for " + rule.field + " · " + JSON.stringify(rule.value);
    case "map":
      return (
        rule.field +
        " · " +
        rule.values.map((p) => JSON.stringify(p.from) + " → " + JSON.stringify(p.to)).join(", ")
      );
    case "retain":
      return "Keep " + rule.field + " privately for recovery";
  }
}

export function ReleaseImpact({ review }: { review: MiniAppReview }) {
  const { impact, before, after, request, base } = review;
  const { kind } = impact;
  const occurrences = new Map<string, number>();
  return (
    <section className="grid min-w-0 gap-4 text-sm" aria-label="Release impact">
      <div className="space-y-1">
        <h3 className="wrap-anywhere font-semibold text-lg">{after.title}</h3>
        <p className="text-muted-foreground">
          {operationLabels[kind]} · {base ? "Based on release " + base.generation : "First release"}
        </p>
      </div>
      <dl className="grid grid-cols-3 divide-x rounded-lg border py-3">
        {(
          [
            ["Affected", impact.affected],
            ["Rejected", impact.rejected],
            ["Retained", impact.retained],
          ] as const
        ).map(([title, value]) => (
          <div key={title} className="flex min-w-0 flex-col-reverse gap-0.5 px-3">
            <dt className="text-muted-foreground text-xs">{title}</dt>
            <dd className="font-medium text-xl tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {impact.rejected > 0 && (
        <p role="alert" className="font-medium text-destructive">
          Resolve the rejected records before requesting review.
        </p>
      )}
      {impact.changes.length > 0 ? (
        <ul className="grid gap-2">
          {impact.changes.map((change) => {
            const key = JSON.stringify([change.collectionId, change.field, change.kind]);
            const occurrence = (occurrences.get(key) ?? 0) + 1;
            occurrences.set(key, occurrence);
            const c =
              after.collections.find((c) => c.id === change.collectionId) ??
              before?.collections.find((c) => c.id === change.collectionId);
            const field =
              c?.fields.find((f) => f.id === change.field) ??
              before?.collections
                .find((c) => c.id === change.collectionId)
                ?.fields.find((f) => f.id === change.field);
            const changeLabel = { added: "Added", removed: "Removed", changed: "Changed" }[change.kind];
            return (
              <li key={key + "-" + occurrence} className="flex min-w-0 gap-3">
                <span className="w-16 shrink-0 text-muted-foreground">{changeLabel}</span>
                <span className="wrap-anywhere">
                  {c?.label ?? "Collection"}
                  {field ? " · " + field.label : ""}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>No field changes.</p>
      )}
      {request.kind !== "public" && request.transforms.length > 0 && (
        <ul className="grid gap-1 rounded-lg bg-muted/50 p-3">
          {request.transforms.map((r) => (
            <li className="wrap-anywhere" key={JSON.stringify(r)}>
              {mappingText(r)}
            </li>
          ))}
        </ul>
      )}
      {kind === "recovery" ? (
        <p>
          Recovery creates a new release. Later edits that match the target schema stay in place. Deleted
          records and withdrawn links stay removed.
        </p>
      ) : (
        kind !== "public" && (
          <p>
            {base
              ? "Existing grants stay in place. Versions can be recovered through a new review."
              : "Only people with an explicit grant can open this app."}{" "}
            Changed values are kept privately for recovery.
          </p>
        )
      )}
      <div className="grid min-w-0 items-start gap-2 sm:grid-cols-2">
        <SchemaDetails title="Before" schema={before} />
        <SchemaDetails title="After" schema={after} />
      </div>
      <details className="min-w-0">
        <summary className="cursor-pointer font-medium">Version · {review.digest.slice(0, 12)}…</summary>
        <dl className="mt-2 space-y-1 break-all text-xs">
          {Object.entries({
            Version: review.digest,
            Source: review.sourceHash,
            Schema: review.schemaHash,
            Bindings: review.bindingHash,
          }).map(([title, value]) => (
            <div key={title}>
              <dt className="text-muted-foreground">{title}</dt>
              <dd className="select-all font-mono">{value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

export function ReviewSubmit({
  review,
  busy,
  onRequest,
}: {
  review: MiniAppReview;
  busy: boolean;
  onRequest: () => void;
}) {
  return (
    <Button
      className="min-h-11"
      onClick={onRequest}
      disabled={
        busy || !review.impact.reversible || review.impact.rejected > 0 || review.status !== "preview"
      }
    >
      Request review
    </Button>
  );
}
