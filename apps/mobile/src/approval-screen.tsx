import { useState } from "react";
import { APPROVAL_SCOPE_LABELS, type ApprovalScope } from "../../../packages/contracts/src/approval-consent";
import { ASK_LIMITS } from "../../../packages/contracts/src/questions";
import type { Choice, Review } from "./decisions";
import { Action, Copy, Entry, Group, Page, Stack } from "./native-ui";
import type { Navigation } from "./navigation";
import { advancedWords, instant, quorumLines, readerLabel } from "./presentation";

type Request = Extract<Review, { type: "approval" }>;
type Question = Extract<Review, { type: "question" }>;
type Props = { nav: Navigation; review: Review };
type ApprovalChoice = Exclude<Choice, { type: "answer" }>;
function accountOf(request: Request) {
  const { account, source } = request.detail.view;
  if (account && "name" in account) return account.name + (account.isDefault ? " · Default account" : "");
  if (account && "other" in account) return "Another account";
  switch (source.account) {
    case "bot":
      return "Agent account";
    case "org":
      return "Organization account";
    case "requester":
      return "Requester’s account";
    default:
      return null;
  }
}

function Effect({ review }: { review: Request }) {
  const { view, expiresAt, subagent, quorum } = review.detail;
  const account = accountOf(review);
  return (
    <>
      <Group>
        <Copy kind="label">{view.title}</Copy>
        <Copy>{`${view.agent.displayName} for ${view.requestedFor.displayName}`}</Copy>
        {subagent ? <Copy>{"Subagent · " + subagent.name}</Copy> : null}
        {review.origin ? <Copy>{"In " + review.origin}</Copy> : null}
        <Copy>{"Expires " + instant(expiresAt)}</Copy>
        {view.useBy ? <Copy>{"Use by " + instant(view.useBy)}</Copy> : null}
      </Group>
      <Group>
        <Copy kind="label">What will happen</Copy>
        <Copy>{`${view.source.name} · ${view.source.kind}`}</Copy>
        <Copy kind="code">{view.tool}</Copy>
        {account ? <Copy>{"Account · " + account}</Copy> : null}
        {view.source.keyName ? <Copy>{"Key name · " + view.source.keyName}</Copy> : null}
        {view.target ? <Copy>{"Target · " + view.target}</Copy> : null}
        {view.tainted ? <Copy>This request used outside content.</Copy> : null}
        {view.notices.hiddenCharacters ? <Copy>Hidden characters are marked in the arguments.</Copy> : null}
        {view.notices.maskedSecret ? <Copy>Sensitive values are masked.</Copy> : null}
        {review.warnings.map((warning, index) => (
          <Copy key={index}>{warning}</Copy>
        ))}
        <Copy kind="label">Full arguments</Copy>
        <Copy kind="code">{view.argumentsJson}</Copy>
      </Group>
      <Group>
        <Copy kind="label">Who can see and decide</Copy>
        <Copy>{view.approverLabel}</Copy>
        <Copy>{readerLabel(view.audience.detailReaders, "detail")}</Copy>
        {review.origin ? <Copy>{readerLabel(view.audience.conversationReaders, "conversation")}</Copy> : null}
        {view.policy ? (
          <Copy>{`Rule · ${view.policy.scopeLabel} · ${view.policy.pattern} · ${view.policy.mode}`}</Copy>
        ) : null}
        {quorumLines(quorum).map((value) => (
          <Copy key={value}>{value}</Copy>
        ))}
      </Group>
    </>
  );
}

function Decide({ nav, review }: { nav: Navigation; review: Request }) {
  const [scope, setScope] = useState<ApprovalScope>("once");
  const [choice, setChoice] = useState<ApprovalChoice | null>(null);
  const reject = choice?.type === "deny";
  const cancel = () => setChoice(null);
  const label = reject ? "Confirm rejection" : "Confirm approval";
  const exit = () => nav.list("approvals");
  return (
    <Page
      key={choice ? "confirm" : "choose"}
      title={choice ? label : "Review request"}
      testID={choice ? "ocw.confirm-review" : "ocw.approval-review"}
      back={choice ? cancel : exit}
    >
      <Effect review={review} />
      {choice ? (
        <Group>
          <Copy kind="label">{reject ? "Reject this request?" : "Allow this action?"}</Copy>
          {choice.type === "approve" ? (
            <Copy>{"Permission · " + APPROVAL_SCOPE_LABELS[choice.scope]}</Copy>
          ) : null}
          <Copy kind="hint">Tandem will check this request again before submitting your choice.</Copy>
          <Action
            label={label}
            kind={reject ? "danger" : "main"}
            testID="ocw.confirm"
            onPress={() => nav.decide(review, choice)}
          />
          <Action label="Cancel" testID="ocw.cancel" onPress={cancel} />
        </Group>
      ) : (
        <Stack>
          <Copy kind="label">Permission</Copy>
          {review.scopes.map((value) => (
            <Action
              key={value}
              label={APPROVAL_SCOPE_LABELS[value]}
              selected={scope === value}
              testID={"ocw.scope." + value}
              role="radio"
              onPress={() => setScope(value)}
            />
          ))}
          {scope !== "once" ? (
            <Copy live>This permission also covers later matching requests for the selected duration.</Copy>
          ) : null}
          <Action
            label="Approve"
            testID="ocw.approve"
            kind="main"
            onPress={() => setChoice({ type: "approve", scope })}
          />
          <Action
            label="Reject"
            testID="ocw.reject"
            kind="danger"
            onPress={() => setChoice({ type: "deny" })}
          />
          <Action label="Cancel" testID="ocw.cancel" onPress={exit} />
        </Stack>
      )}
    </Page>
  );
}

function Answer({ nav, review }: { nav: Navigation; review: Question }) {
  const { question: q, agent, origin } = review;
  const [selected, setSelected] = useState<number | "other" | null>(null);
  const [text, setText] = useState("");
  const [confirm, setConfirm] = useState(false);
  const answer: Extract<Choice, { type: "answer" }>["answer"] | null =
    typeof selected === "number"
      ? { option: selected }
      : selected === "other" && text.trim()
        ? { other: text.trim() }
        : null;
  const cancel = () => setConfirm(false);
  const exit = () => nav.list("approvals");
  return (
    <Page
      key={confirm ? "confirm" : "choose"}
      title={confirm ? "Confirm answer" : "Question"}
      testID="ocw.question"
      back={confirm ? cancel : exit}
    >
      <Group>
        <Copy>{agent}</Copy>
        {origin ? <Copy>{"In " + origin}</Copy> : null}
        <Copy kind="label">{q.question}</Copy>
        <Copy kind="hint">{"Expires " + instant(q.expiresAt)}</Copy>
      </Group>
      {confirm && answer ? (
        <Group>
          <Copy kind="label">Your answer</Copy>
          <Copy>{"other" in answer ? answer.other : (q.options[answer.option] ?? "")}</Copy>
          <Copy kind="hint">Your answer will be posted as you in the conversation.</Copy>
          <Action
            label="Send answer"
            kind="main"
            testID="ocw.send-answer"
            onPress={() => nav.decide(review, { type: "answer", answer })}
          />
          <Action label="Cancel" onPress={cancel} />
        </Group>
      ) : (
        <Stack>
          {q.options.map((name, index) => (
            <Action
              key={name}
              role="radio"
              label={name}
              selected={selected === index}
              testID={"ocw.option." + index}
              onPress={() => setSelected(index)}
            />
          ))}
          {q.allowOther ? (
            <Action
              role="radio"
              label="Other"
              selected={selected === "other"}
              onPress={() => setSelected("other")}
            />
          ) : null}
          {q.allowOther && selected === "other" ? (
            <Entry
              label="Your answer"
              multiline
              maxLength={ASK_LIMITS.otherMax}
              value={text}
              onChangeText={setText}
              autoComplete="off"
              importantForAutofill="no"
            />
          ) : null}
          <Action
            label="Review answer"
            kind="main"
            testID="ocw.review-answer"
            disabled={!answer}
            onPress={() => setConfirm(true)}
          />
          <Action label="Cancel" onPress={exit} />
        </Stack>
      )}
    </Page>
  );
}

export function ApprovalScreen({ nav, review }: Props) {
  if (review.type === "connection_request") {
    const words = advancedWords();
    return (
      <Page title={words.summary_turn_on} testID="ocw.connection-request" back={() => nav.list("approvals")}>
        {review.path ? (
          <Action label={words.advanced_open} kind="main" onPress={() => nav.handoff(review)} />
        ) : (
          <Copy>{words.advanced_web}</Copy>
        )}
      </Page>
    );
  }
  if (review.type === "question") return <Answer nav={nav} review={review} />;
  if (review.type === "approval") return <Decide nav={nav} review={review} />;
  return (
    <Page title="Open request" testID="ocw.open-only" back={() => nav.list("approvals")}>
      <Copy>This action needs its own review. Sign in to the workspace in your browser to continue.</Copy>
      <Action label="Open in workspace" kind="main" onPress={() => nav.handoff(review)} />
    </Page>
  );
}
