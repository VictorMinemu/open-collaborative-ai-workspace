"use client";

import {
  canonicalJson,
  type MiniAppPublicProjection,
  type MiniAppReview,
  sameAppScope,
} from "@ocw/contracts";
import { publicExpiry, publicModes } from "./public-link-controls";

export function validPublicReview(review: MiniAppReview) {
  const { projection, base, request } = review;
  if (
    !projection ||
    !base ||
    request.kind !== "public" ||
    review.impact.kind !== "public" ||
    !sameAppScope(base, request.scope) ||
    base.appId !== review.appId ||
    base.digest !== review.digest ||
    Date.parse(projection.expiresAt) <= Date.now()
  )
    return false;
  const { proposal } = request;
  const source = review.after.collections.find((c) => c.id === proposal.collectionId);
  if (
    source?.mode !== "shared" ||
    source.label !== projection.destination ||
    review.after.title !== projection.title ||
    proposal.mode !== projection.mode ||
    proposal.fields.length !== projection.fields.length
  )
    return false;
  if (projection.mode === "read") {
    if (
      proposal.mode !== "read" ||
      projection.rows.length !== proposal.rows.length ||
      source.source.kind !== "documents"
    )
      return false;
    const publicFields = source.source.publicFields;
    if (!proposal.fields.every((f) => publicFields.includes(f))) return false;
  } else if (source.source.kind !== "submissions") return false;
  return projection.fields.every((f, i) => {
    const live = source.fields.find((s) => s.id === f.id);
    if (!live || f.id !== proposal.fields[i]) return false;
    const { default: _, ...field } = live;
    return canonicalJson(f) === canonicalJson({ ...field, writable: projection.mode === "submit" });
  });
}

export function MiniAppPublicReview({
  projection,
  releaseNumber,
  rowIds,
}: {
  projection: MiniAppPublicProjection;
  releaseNumber: number;
  rowIds?: readonly string[];
}) {
  const p = projection;
  return (
    <section aria-label="Public preview" data-testid="public-review" className="grid min-w-0 gap-3 text-sm">
      <div className="grid min-w-0 gap-1">
        <h3 className="font-semibold text-base">{publicModes[p.mode]}</h3>
        <p className="wrap-anywhere font-medium">
          {p.title} · Release {releaseNumber}
        </p>
        <p>Anyone with the link · Expires {publicExpiry(p.expiresAt)}</p>
        <p className="wrap-anywhere">Destination · {p.destination}</p>
      </div>
      {p.mode === "read" ? (
        <>
          <p>
            This public copy does not update when records change. Visitors can read only the entries and
            fields below.
          </p>
          <ol className="max-h-72 min-w-0 divide-y overflow-y-auto rounded-md border px-3">
            {p.rows.map((row, i) => (
              <li key={rowIds?.[i] ?? JSON.stringify(row)} className="py-3">
                <dl className="grid gap-2">
                  {p.fields.map((f) => {
                    const value = row[f.id];
                    return (
                      <div key={f.id} className="wrap-anywhere grid gap-1">
                        <dt className="font-medium text-muted-foreground text-xs">{f.label}</dt>
                        <dd className="whitespace-pre-wrap">
                          {typeof value === "boolean" ? (value ? "Yes" : "No") : (value ?? "—")}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
          <p>
            Anyone with the link can submit this empty form. Visitors cannot view answers. Treat every
            submission as untrusted.
          </p>
          <ul className="min-w-0 divide-y rounded-md border px-3">
            {p.fields.map((f) => (
              <li key={f.id} className="wrap-anywhere py-3">
                <p className="font-medium">{f.label}</p>
                <p className="text-muted-foreground">
                  {f.type} · {f.required ? "Required" : "Optional"}
                </p>
                {f.type === "choice" && <p>{f.choices.join(" · ")}</p>}
                {f.type === "text" && <p>Up to {f.maxLength} characters</p>}
                {f.type === "number" && (
                  <p>
                    From {f.min} to {f.max} · {f.precision} decimal places
                  </p>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="text-muted-foreground">
        Revoking this link stops future access. It cannot remove downloaded copies.
      </p>
    </section>
  );
}
