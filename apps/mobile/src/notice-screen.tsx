import type { Notice, NoticeTab } from "../../../packages/contracts/src/notices";
import { Action, Copy, Group, Page, Stack } from "./native-ui";
import type { Navigation } from "./navigation";
import { instant } from "./presentation";

export function NoticeScreen({
  nav,
  notice,
  filter,
}: {
  nav: Navigation;
  notice: Notice;
  filter: NoticeTab;
}) {
  const back = () => nav.list("notices", filter);
  const canOpen = notice.recovery === undefined ? !!notice.link : !!notice.recovery;
  return (
    <Page title="Notice" testID="ocw.notice" back={back} onRefresh={() => nav.notice(notice.id, filter)}>
      <Group>
        <Copy kind="hint">{instant(notice.createdAt)}</Copy>
        <Copy kind="label">{notice.title}</Copy>
        {notice.body ? <Copy>{notice.body}</Copy> : null}
        {notice.snoozedUntil ? <Copy>{"Snoozed until " + instant(notice.snoozedUntil)}</Copy> : null}
        {canOpen ? (
          <Action
            label="Open in workspace"
            testID="ocw.notice-open"
            kind="main"
            onPress={() => nav.openNotice(notice)}
          />
        ) : null}
      </Group>
      <Stack>
        {notice.state === "open" ? (
          <Action
            label="Mark as seen"
            testID="ocw.seen"
            onPress={() => nav.change(notice, { state: "seen" }, filter)}
          />
        ) : null}
        {notice.state !== "done" ? (
          <Action
            label="Mark as done"
            testID="ocw.done"
            onPress={() => nav.change(notice, { state: "done" }, filter)}
          />
        ) : null}
        {notice.state !== "open" ? (
          <Action label="Reopen" onPress={() => nav.change(notice, { state: "open" }, filter)} />
        ) : null}
        {notice.state !== "done" ? (
          <Action
            label="Snooze for one hour"
            testID="ocw.snooze"
            onPress={() =>
              nav.change(
                notice,
                { state: "snoozed", snoozedUntil: new Date(Date.now() + 3600000).toISOString() },
                filter,
              )
            }
          />
        ) : null}
      </Stack>
    </Page>
  );
}
