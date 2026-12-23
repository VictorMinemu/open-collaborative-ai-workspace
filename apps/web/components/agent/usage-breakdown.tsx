import type { UsageGroup, UsageTotal } from "@ocw/contracts";
export const activityName: Record<UsageGroup["activity"], string> = {
  chat: "Chats",
  agents: "Tasks and bots",
  work_zone: "Work Zone",
  private: "Incognito",
  meetings: "Meetings",
  dictation: "Transcription",
};
export const backendName: Record<UsageGroup["backend"], string> = {
  org_key: "Organization key",
  chatgpt_plan: "Personal ChatGPT plan",
  pool_chatgpt: "ChatGPT pool",
  pool_claude: "Claude pool",
  runtime: "Direct runtime",
  mock: "Synthetic test",
  self_hosted: "Self-hosted",
  unknown: "Unknown",
};
const coverageName: Record<UsageGroup["coverage"], string> = {
  measured: "Measured",
  estimated: "Estimated",
  partial: "Partial",
  aggregate: "Aggregate",
  historical: "Historical",
  unavailable: "Measurement unavailable",
  pending: "Pending",
  in_doubt: "Unresolved",
};
const categoryName: Record<UsageGroup["category"], string> = {
  metered: "Metered",
  subscription: "Included in subscription",
  synthetic: "Synthetic test",
  self_hosted: "Self-hosted",
  unknown: "Price unavailable",
};
export const integer = (v: string) => BigInt(v).toLocaleString("en-US");
function precise(v: string, digits: number) {
  const padded = v.padStart(digits + 1, "0");
  return integer(padded.slice(0, -digits)) + "." + padded.slice(-digits);
}
export const dollars = (v: string) => "$" + precise(v, 6);
export const seconds = (v: string) => precise(v, 3) + " s";
function Amounts({ total: t }: { total: UsageTotal }) {
  return (
    <>
      {t.costMicrosUsd !== null && <span className="block">{dollars(t.costMicrosUsd)}</span>}
      {t.estimatedMicrosUsd !== null && (
        <span className="block">Estimated {dollars(t.estimatedMicrosUsd)}</span>
      )}
    </>
  );
}
export function UsageSummary({ total: t }: { total: UsageTotal }) {
  const showKnown = t.costMicrosUsd !== null || t.estimatedMicrosUsd !== null;
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-y py-4 text-sm tabular-nums sm:grid-cols-4">
      <div>
        <dt className="text-muted-foreground">Observed calls</dt>
        <dd className="mt-1 text-lg font-semibold">{integer(t.calls)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Other records</dt>
        <dd className="mt-1 text-lg font-semibold">{integer(t.otherRecords)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Transcription</dt>
        <dd className="mt-1 text-lg font-semibold">{seconds(t.audioMs)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Known cost (USD)</dt>
        <dd className="mt-1 font-medium [overflow-wrap:anywhere]">
          {showKnown ? <Amounts total={t} /> : "No amount recorded"}
        </dd>
      </div>
    </dl>
  );
}
export function UsageBreakdown({ groups }: { groups: readonly UsageGroup[] }) {
  return (
    <div className="space-y-3">
      <h2 className="font-semibold" id="usage-groups">
        Usage by activity and model
      </h2>
      <div
        role="region"
        aria-labelledby="usage-groups"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the wide table needs keyboard scrolling on small screens.
        tabIndex={0}
        className="scrollbar-thin overflow-x-auto rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table className="w-full min-w-[42rem] text-left text-sm tabular-nums">
          <caption className="sr-only">
            Model activity, coverage, token counts and recorded cost in US dollars
          </caption>
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              {["Activity and model", "Calls", "Tokens or duration", "Cost and coverage"].map((h) => (
                <th key={h} scope="col" className="p-3 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {groups.map((g) => {
              const t = g.total;
              return (
                <tr
                  key={JSON.stringify([g.activity, g.backend, g.provider, g.model, g.priceRef, g.coverage])}
                  className="align-top"
                >
                  <th scope="row" className="max-w-52 p-3 font-medium [overflow-wrap:anywhere]">
                    {activityName[g.activity]}
                    <span className="mt-1 block font-normal">{g.model}</span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      {g.provider} · {backendName[g.backend]}
                    </span>
                  </th>
                  <td className="p-3">
                    {t.calls === "0" ? "—" : integer(t.calls)}
                    {t.otherRecords !== "0" && (
                      <span className="block text-xs text-muted-foreground">
                        {integer(t.otherRecords)} other
                      </span>
                    )}
                  </td>
                  <td className="p-3">
                    {g.activity === "dictation" ? (
                      seconds(t.audioMs)
                    ) : ["unavailable", "pending", "in_doubt"].includes(g.coverage) ? (
                      "Unavailable"
                    ) : (
                      <>
                        <span className="block">Input {integer(t.inputTokens)}</span>
                        <span className="block text-xs text-muted-foreground">
                          Cached {integer(t.cachedInputTokens)}
                        </span>
                        <span className="block">Output {integer(t.outputTokens)}</span>
                        <span className="block text-xs text-muted-foreground">
                          Reasoning {integer(t.reasoningTokens)}
                        </span>
                      </>
                    )}
                  </td>
                  <td className="max-w-48 p-3 [overflow-wrap:anywhere]">
                    <Amounts total={t} />
                    <span className="block">{categoryName[g.category]}</span>
                    <span className="block text-xs text-muted-foreground">
                      {coverageName[g.coverage]}
                      {g.priceRef && ` · ${g.priceRef}`}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Input includes cached tokens. Output includes reasoning. Other records cover historical totals,
        runtime summaries and calls awaiting confirmation. Missing prices are excluded from known cost.
      </p>
    </div>
  );
}
