import type { ApprovalDetail } from "@ocw/contracts";
import { useId } from "react";
import { ArgumentsView } from "./arguments-view";
import { sessionTextLabel } from "./session-change";
import { Field, PreviewValue, RequestNotices, SECTION_TITLE } from "./tool-call-view";
import { untrustedNodes } from "./untrusted-text";

/**
 * The review of a kind without a screen of its own: its fields. Where the server says which of them will be sent
 * (07.42-13, ADR-0117 §4), those stand under a heading of their own: whoever asked chose their names, so one called
 * "Account" or "Asked by" must not read as something the workspace says.
 */
export function FieldsView({ view }: { view: Extract<ApprovalDetail["view"], { type: "fields" }> }) {
  const { fields, sent } = view;
  const ours = sent ? fields.slice(0, sent.from) : fields;
  const args = sent ? fields.slice(sent.from) : [];
  const { automationText: schedule, sessionChange: session } = view;
  const texts = schedule
    ? ([
        ["Current text", schedule.current],
        ["Proposed text", schedule.proposed],
      ] as const)
    : session
      ? ([
          [sessionTextLabel(session.action, "current"), session.current],
          [sessionTextLabel(session.action, "proposed"), session.proposed],
        ] as const)
      : [];
  return (
    <>
      {ours.length > 0 ? (
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
          {ours.map((f) => (
            <div key={f.label} className="contents">
              <dt className="text-muted-foreground text-xs">{f.label}</dt>
              <dd className="break-words text-sm">{f.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {texts.some(([, text]) => text !== undefined) ? (
        <section className="grid min-w-0 gap-3">
          {texts.map(([label, text]) =>
            text === undefined ? null : (
              <div key={label} className="grid gap-1.5">
                <h2 className={SECTION_TITLE}>{label}</h2>
                <p
                  dir="auto"
                  className="whitespace-pre-wrap rounded-md border p-3 text-sm [overflow-wrap:anywhere]"
                >
                  {text ? untrustedNodes(text) : "Empty"}
                </p>
              </div>
            ),
          )}
        </section>
      ) : null}
      {sent && (args.length > 0 || sent.cut) ? <WhatIsSent {...sent} fields={args} /> : null}
    </>
  );
}

/** What a call sends to a service, in the words of whoever asked for it. */
export function WhatIsSent({
  fields,
  cut,
  notices,
  json,
}: {
  fields: { label: string; value: string }[];
  /** Some values are not whole; `json` is. */
  cut: boolean;
  notices: { hiddenCharacters: boolean; maskedSecret: boolean };
  json: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid="approval-sent" className="grid min-w-0 gap-3">
      <h2 id={id} className={SECTION_TITLE}>
        What will be sent
      </h2>
      <dl className="grid min-w-0 gap-2.5">
        {fields.map((f, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: two names can read the same, and the list never reorders
          <Field key={i} label={untrustedNodes(f.label)}>
            <PreviewValue value={f.value} />
          </Field>
        ))}
      </dl>
      <RequestNotices notices={notices} />
      {cut ? (
        <>
          <p className="text-muted-foreground text-xs">
            Some values are cut here. All arguments shows them in full.
          </p>
          <ArgumentsView json={json} bytes={new TextEncoder().encode(json).length} />
        </>
      ) : null}
    </section>
  );
}
