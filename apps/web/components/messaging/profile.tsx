"use client";
import {
  type MessagingAccount,
  MessagingProfile,
  MessagingProfiles,
  MessagingScope,
  type MessagingWindow,
  messagingDisclosure,
  modelRefKey,
} from "@ocw/contracts";
import { Bot, ChevronDown, FileCheck2, ShieldQuestion } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import type { EditorProps } from "./accounts";
import {
  accountPath,
  actionClass,
  bodyClass,
  Failure,
  fieldClass,
  Loading,
  note,
  rowClass,
  sectionClass,
  selectClass,
  useAction,
  usePrivateQuery,
} from "./private";
import { RoutingEditor } from "./routing";
import { AutomaticReplies, eur, micros, ScheduleLimits, windowLabel } from "./schedule-limits";

export function botOptions(account: MessagingAccount, data: MessagingProfiles) {
  const current = data.profiles[0];
  return account.mode === "public" && current ? data.bots.filter((b) => b.id === current.agentId) : data.bots;
}
const status = {
  pending: "Waiting for owner approval",
  approved: "Approved",
  declined: "Declined",
  withdrawn: "Approval withdrawn",
};
export function PublicSummary({
  profile,
  provider,
}: {
  profile: MessagingProfile;
  provider: MessagingAccount["provider"];
}) {
  const { scope } = profile;
  const Icon = profile.consent === "approved" ? FileCheck2 : ShieldQuestion;
  return (
    <div className="@container grid min-w-0 gap-3 break-words text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3">
        <strong className="mr-auto min-w-0 [overflow-wrap:anywhere]">{scope.name}</strong>
        <span className="inline-flex items-center gap-1.5 text-xs">
          <Icon size={15} aria-hidden />
          {status[profile.consent]}
        </span>
        <span className="text-xs text-muted-foreground">Revision {profile.revision}</span>
      </div>
      <dl className="grid min-w-0 gap-3 [&_dd]:whitespace-pre-wrap [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-muted-foreground [&_dt]:text-xs">
        <div>
          <dt>Purpose</dt>
          <dd>{scope.purpose}</dd>
        </div>
        <div>
          <dt>
            {profile.consent === "pending"
              ? "Proposed public instructions"
              : profile.consent === "approved"
                ? "Approved public instructions"
                : "Public instructions"}
          </dt>
          <dd>{scope.instructions}</dd>
        </div>
        <div>
          <dt>Allowed topics</dt>
          <dd>{scope.topics.join(", ")}</dd>
        </div>
        <div>
          <dt>Languages</dt>
          <dd>{scope.languages.join(", ")}</dd>
        </div>
        <div>
          <dt>First reply</dt>
          <dd
            className={
              provider === "telegram"
                ? "mt-1.5 w-fit max-w-full rounded-2xl rounded-bl-sm bg-sky-500/10 px-3.5 py-2.5 leading-relaxed"
                : "mt-1.5 w-fit max-w-full rounded-xl rounded-tl-sm bg-emerald-500/10 px-3.5 py-2.5 leading-relaxed"
            }
          >
            {profile.disclosure}
          </dd>
        </div>
      </dl>
      <dl className="grid min-w-0 gap-3 border-t pt-3 @md:grid-cols-2 [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-muted-foreground [&_dt]:text-xs">
        <div>
          <dt>Model</dt>
          <dd>
            {scope.model.provider} · {scope.model.modelId}
          </dd>
        </div>
        <div>
          <dt>Hours · {scope.zone}</dt>
          <dd>{scope.windows.map(windowLabel).join(", ") || "Closed"}</dd>
        </div>
        <div>
          <dt>Daily limit per contact</dt>
          <dd>
            {scope.contactLimit} replies · €{eur(scope.contactMicroEur)}
          </dd>
        </div>
        <div>
          <dt>Daily limit per account</dt>
          <dd>
            {scope.accountLimit} replies · €{eur(scope.accountMicroEur)}
          </dd>
        </div>
      </dl>
    </div>
  );
}
const csv = (value: string) =>
  value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
function PurposeFields({
  account,
  data,
  bot,
  refresh,
  close,
}: {
  account: MessagingAccount;
  data: MessagingProfiles;
  bot: MessagingProfiles["bots"][number];
  refresh: () => void;
  close: () => void;
}) {
  const [initial] = useState(data);
  const scope = initial.profiles.find((p) => p.agentId === bot.id)?.scope;
  const [purpose, setPurpose] = useState(scope?.purpose ?? "");
  const [windows, setWindows] = useState<MessagingWindow[]>(scope?.windows ?? []);
  const [error, setError] = useState("");
  const action = useAction();
  const stale = initial.revision !== data.revision || initial.revision !== account.revision;
  const submit = (form: HTMLFormElement) => {
    if (stale) return;
    const fields = new FormData(form),
      field = (name: string) => String(fields.get(name) ?? "").trim();
    const model = data.models.find((m) => modelRefKey(m) === field("model"));
    const approved = MessagingScope.safeParse({
      name: field("name"),
      purpose,
      instructions: field("instructions"),
      topics: csv(field("topics")),
      languages: csv(field("languages")),
      zone: field("zone"),
      contactLimit: Number(field("contactLimit")),
      accountLimit: Number(field("accountLimit")),
      contactMicroEur: micros(field("contactMicroEur")),
      accountMicroEur: micros(field("accountMicroEur")),
      model,
      windows,
    });
    if (!approved.success) {
      const problem = String(approved.error.issues[0]?.path[0] ?? "contactLimit");
      const target = form.elements.namedItem(problem);
      if (target instanceof HTMLElement) target.focus();
      setError(
        "Check the language codes, local hours, model and limits. Use positive EUR amounts with up to six decimals. Contact limits must fit within the account limits.",
      );
      return;
    }
    setError("");
    void action.run(
      (signal) =>
        api.post(`${accountPath(account.id)}/profiles`, {
          signal,
          schema: MessagingProfile,
          body: { agentId: bot.id, expectedRevision: initial.revision, scope: approved.data },
        }),
      () => {
        close();
        refresh();
      },
    );
  };
  return (
    <form
      id="public-purpose"
      className={bodyClass}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        submit(e.currentTarget);
      }}
    >
      <label htmlFor="public-name" className={fieldClass}>
        Public name
        <Input
          id="public-name"
          className="min-h-11"
          name="name"
          required
          maxLength={80}
          defaultValue={scope?.name}
        />
      </label>
      <label htmlFor="public-purpose-text" className={fieldClass}>
        Purpose
        <Input
          id="public-purpose-text"
          className="min-h-11"
          name="purpose"
          required
          maxLength={180}
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
        />
      </label>
      <label htmlFor="public-instructions" className={fieldClass}>
        Public instructions
        <Textarea
          id="public-instructions"
          name="instructions"
          aria-describedby="public-instructions-note"
          maxLength={1200}
          rows={4}
          required
          defaultValue={scope?.instructions}
        />
      </label>
      <p id="public-instructions-note" className={note}>
        Include the facts, wording and prices a public reply may use. Anything outside this scope goes to a
        person.
      </p>
      <label htmlFor="public-topics" className={fieldClass}>
        Allowed topics
        <Input
          id="public-topics"
          className="min-h-11"
          name="topics"
          maxLength={784}
          required
          placeholder="tickets, opening hours"
          defaultValue={scope?.topics.join(", ")}
        />
        <span className={note}>Enter exact questions or phrases, separated by commas.</span>
      </label>
      <label htmlFor="public-languages" className={fieldClass}>
        Language codes
        <Input
          id="public-languages"
          className="min-h-11"
          name="languages"
          required
          maxLength={64}
          placeholder="en, es"
          defaultValue={scope?.languages.join(", ")}
        />
      </label>
      <div className="grid gap-1 rounded-lg bg-muted/60 p-3">
        <h4 className="font-medium">First reply</h4>
        <p>{messagingDisclosure(purpose.trim() || "your declared purpose")}</p>
      </div>
      <label className={fieldClass}>
        Model with verified price
        <select
          name="model"
          className={selectClass}
          required
          defaultValue={scope ? modelRefKey(scope.model) : ""}
        >
          <option value="">Choose a model</option>
          {data.models.map((model) => (
            <option key={modelRefKey(model)} value={modelRefKey(model)}>
              {model.provider} · {model.modelId}
            </option>
          ))}
        </select>
      </label>
      {!data.models.length && <p>No verified price</p>}
      <ScheduleLimits scope={scope} windows={windows} setWindows={setWindows} />
      <p className={note}>
        BAJA stops all replies. PERSONA requests a human. Only the contact can opt back in with ALTA and a new
        message. Editing a personal profile requires a new owner decision.
      </p>
      {error && (
        <p role="alert">
          <a className="underline" href="#public-purpose">
            {error}
          </a>
        </p>
      )}
      {(action.issue || stale) && <Failure issue={action.issue ?? "changed"} retry={refresh} />}
      {stale && (
        <p>
          Your draft is separate from the latest settings. Close the editor to start again from the new
          revision.
        </p>
      )}
      <div className={rowClass}>
        <Button type="submit" className={actionClass} disabled={action.busy || stale || !data.models.length}>
          {bot.personal ? "Request owner approval" : "Save public profile"}
        </Button>
        <Button className={actionClass} variant="outline" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
export function PublicProfileEditor({
  account,
  data,
  refresh,
  close,
}: EditorProps & { data: MessagingProfiles; close: () => void }) {
  const choices = botOptions(account, data);
  const [selected, setSelected] = useState(account.mode === "public" ? (choices[0]?.id ?? "") : "");
  const bot = choices.find((b) => b.id === selected);
  return (
    <div className={bodyClass}>
      <label className={fieldClass}>
        Bot
        <select className={selectClass} value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="">Choose an eligible bot</option>
          {choices.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      {bot ? (
        <PurposeFields key={bot.id} bot={bot} data={data} account={account} refresh={refresh} close={close} />
      ) : (
        <Button variant="outline" className={actionClass} onClick={close}>
          Cancel
        </Button>
      )}
    </div>
  );
}
export function ProfileEntry({
  account,
  data,
  onEdit,
}: {
  account: MessagingAccount;
  data: MessagingProfiles;
  onEdit: () => void;
}) {
  return botOptions(account, data).length ? (
    <Button
      className={actionClass}
      variant="outline"
      disabled={data.revision !== account.revision}
      onClick={onEdit}
    >
      {data.profiles.length ? "Edit public profiles" : "Add public profile"}
      <ChevronDown />
    </Button>
  ) : (
    <p className={note}>No eligible bots are available. Check the bot’s status and permissions.</p>
  );
}
export function PublicProfiles({ account, refresh }: EditorProps) {
  const [editing, setEditing] = useState(false);
  const { data, issue, reload } = usePrivateQuery(
    `${accountPath(account.id)}/profiles`,
    MessagingProfiles,
    12000,
  );
  const optionsRevision = data?.revision;
  useEffect(() => {
    if (optionsRevision !== undefined && optionsRevision < account.revision) reload();
  }, [optionsRevision, account.revision, reload]);
  const update = () => {
    refresh();
    reload();
  };
  if (issue) return <Failure issue={issue} retry={reload} />;
  if (!data) return <Loading label="Checking public profiles…" />;
  return (
    <>
      <section className={sectionClass}>
        <h3 className="flex items-center gap-2 font-semibold text-base">
          <Bot aria-hidden size={16} />
          {account.mode === "public" ? "One public bot" : "Public profiles"}
        </h3>
        <p className={note}>
          Only the public scope below goes to the approved model. Keep secrets and private instructions out.
        </p>
        {data.profiles.map((p) => (
          <details className="rounded-md border p-3" key={p.id}>
            <summary className="min-h-11 cursor-pointer py-3 font-medium">
              {p.scope.name} · {status[p.consent]}
            </summary>
            <PublicSummary profile={p} provider={account.provider} />
          </details>
        ))}
        {editing ? (
          <PublicProfileEditor
            account={account}
            data={data}
            refresh={update}
            close={() => setEditing(false)}
          />
        ) : (
          <ProfileEntry account={account} data={data} onEdit={() => setEditing(true)} />
        )}
      </section>
      <section className={sectionClass}>
        <AutomaticReplies account={account} refresh={refresh} />
      </section>
      {account.mode === "shared" && (
        <RoutingEditor account={account} profiles={data.profiles} refresh={update} />
      )}
    </>
  );
}
