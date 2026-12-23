import type { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import type { Notice, NoticeTab } from "../../../packages/contracts/src/notices";
import { type DecisionResult, decisionMessage } from "./decisions";
import { type Inbox, itemKey } from "./inbox";
import { Action, Copy, Group, Page, Stack } from "./native-ui";
import type { Navigation } from "./navigation";
import { advancedWords, approvalLine, instant, quorumLines } from "./presentation";

function ApprovalRow({ row, nav, index }: { row: InboxItem; nav: Navigation; index: number }) {
  const line = approvalLine(row);
  const label =
    row.type === "connection_request"
      ? advancedWords().advanced_open
      : row.type === "question"
        ? "Review question"
        : row.decision === "inline"
          ? "Review request"
          : "Open request";
  return (
    <Group>
      <Copy kind="hint">{line.kind}</Copy>
      <Copy kind="label">{line.title}</Copy>
      <Copy>{line.actor}</Copy>
      {line.agent && line.actor !== line.agent ? <Copy>{"Agent · " + line.agent}</Copy> : null}
      {line.origin ? <Copy>{"In " + line.origin}</Copy> : null}
      {row.type !== "connection_request" ? <Copy kind="hint">{"Expires " + line.expires}</Copy> : null}
      {row.type === "approval"
        ? quorumLines(row.approval.quorum).map((value) => <Copy key={value}>{value}</Copy>)
        : null}
      <Action label={label} onPress={() => nav.review(row)} testID={"ocw.review." + index} />
    </Group>
  );
}
const filters: ReadonlyArray<[NoticeTab, string]> = [
  ["open", "Open"],
  ["snoozed", "Snoozed"],
  ["done", "Done"],
];
function NoticeRow({
  row,
  nav,
  index,
  filter,
}: {
  row: Notice;
  nav: Navigation;
  index: number;
  filter: NoticeTab;
}) {
  return (
    <Group>
      <Copy kind="hint">{`${row.state === "open" ? "New" : row.state === "seen" ? "Seen" : row.state === "done" ? "Done" : "Snoozed"} · ${instant(row.createdAt)}`}</Copy>
      <Copy kind="label">{row.title}</Copy>
      {row.snoozedUntil ? <Copy>{"Until " + instant(row.snoozedUntil)}</Copy> : null}
      <Action label="Read notice" testID={"ocw.read." + index} onPress={() => nav.notice(row.id, filter)} />
    </Group>
  );
}
type Props = {
  nav: Navigation;
  inbox: Inbox;
  tab: "approvals" | "notices";
  result?: DecisionResult;
  noticeChanged?: boolean;
};
export function InboxScreen({ nav, inbox, tab, result, noticeChanged }: Props) {
  const approvals = tab === "approvals";
  const refresh = () => nav.list(tab, inbox.tab);
  return (
    <Page title="Inbox" testID="ocw.inbox" onRefresh={refresh}>
      <Stack row>
        <Action
          label={`Approvals (${inbox.total})`}
          role="tab"
          testID="ocw.approvals"
          selected={approvals}
          onPress={() => nav.list("approvals")}
        />
        <Action
          label={`Notices (${inbox.unseen} new)`}
          role="tab"
          testID="ocw.notices"
          selected={!approvals}
          onPress={() => nav.list("notices")}
        />
      </Stack>
      <Stack row>
        <Action label="Refresh" testID="ocw.refresh" onPress={refresh} />
        <Action label="Notifications" testID="ocw.notifications" onPress={() => nav.settings("refresh")} />
        <Action label="Sign out" testID="ocw.sign-out" onPress={nav.gate.signOut} />
      </Stack>
      {result ? (
        <Copy
          live
          testID={["closed", "already", "changed"].includes(result) ? "ocw.stale" : "ocw.decision-result"}
        >
          {decisionMessage(result)}
        </Copy>
      ) : null}
      {noticeChanged ? <Copy live>Notice updated.</Copy> : null}
      {approvals ? (
        <Stack>
          <Copy kind="label">Needs your attention</Copy>
          {inbox.total === 0 ? <Copy>No pending approvals or questions.</Copy> : null}
          {inbox.total > inbox.approvals.length ? (
            <Copy kind="hint">{`Showing the first ${inbox.approvals.length} of ${inbox.total}.`}</Copy>
          ) : null}
          {inbox.approvals.map((row, index) => (
            <ApprovalRow key={itemKey(row)} index={index} row={row} nav={nav} />
          ))}
        </Stack>
      ) : (
        <Stack>
          <Stack row>
            {filters.map(([filter, name]) => (
              <Action
                key={filter}
                role="radio"
                label={name}
                selected={filter === inbox.tab}
                onPress={() => nav.list("notices", filter)}
              />
            ))}
          </Stack>
          {!inbox.notices.length ? <Copy>No notices here.</Copy> : null}
          {inbox.notices.map((row, index) => (
            <NoticeRow key={row.id} row={row} index={index} filter={inbox.tab} nav={nav} />
          ))}
          {inbox.next ? (
            <Action
              label="Next page"
              testID="ocw.next"
              onPress={() => nav.list("notices", inbox.tab, inbox.next)}
            />
          ) : null}
        </Stack>
      )}
    </Page>
  );
}
