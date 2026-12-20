"use client";
import type { AdaptiveReview } from "@ocw/contracts";

export function LookupReview({ review }: { review: AdaptiveReview }) {
  const rows = [
    ["Installation", review.installation],
    ["Destination", review.destination],
    ["Operation", review.operation],
    ["Record", String(review.arguments.id)],
    ["Result", "Available or unavailable"],
  ] as const;
  return (
    <section className="grid min-w-0 gap-4 text-sm">
      <h2 className="font-semibold text-base">Check inventory availability</h2>
      <dl className="grid min-w-0 gap-4 rounded-xl border p-4">
        {rows.map(([label, value]) => (
          <div key={label} className="grid min-w-0 gap-1">
            <dt className="font-medium text-muted-foreground text-xs">{label}</dt>
            <dd className="wrap-anywhere leading-6" dir="auto">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">
        Once only. This read sends the record number to the listed destination without an account. Your
        decision does not change future reviews.
      </p>
    </section>
  );
}
