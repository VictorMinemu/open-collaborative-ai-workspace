import type { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import type { Notice, NoticeStateUpdate, NoticeTab } from "../../../packages/contracts/src/notices";
import {
  type Choice,
  type DecisionResult,
  handoffReview,
  type Review,
  reviewDecision,
  submitDecision,
} from "./decisions";
import { type Access, type Identity, MobileError, reason } from "./identity";
import { type Inbox, loadInbox } from "./inbox";
import { changeNotice, noticeDestination, readNotice } from "./notice-actions";
import type { AlertState, NotificationConsent } from "./notification-consent";
import { SessionGate } from "./session-gate";
import { startMobile, type Workspace } from "./startup";

type Tab = "approvals" | "notices";
type Screen =
  | { screen: "inbox"; inbox: Inbox; tab: Tab; result?: DecisionResult; noticeChanged?: boolean }
  | { screen: "review"; review: Review }
  | { screen: "notice"; notice: Notice; filter: NoticeTab }
  | { screen: "settings"; status: AlertState };
type Consent = Pick<
  NotificationConsent,
  "beforeLogin" | "beforeResume" | "retire" | "enable" | "disable" | "refresh"
>;
export type Navigation = ReturnType<typeof createNavigation>;

export function workspaceUrl(workspace: Workspace, path: string) {
  const { platform, origin, appId, environment } = workspace;
  if (
    startMobile(platform, environment, origin, appId).screen !== "signed-out" ||
    (path !== "/settings/connections#advanced" &&
      !/^\/(?:approvals|agent|bots|work-zone|settings|skills|messaging)(?:\/[A-Za-z0-9_-]+)*(?:\?[a-zA-Z]+=[A-Za-z0-9_-]+(?:&[a-zA-Z]+=[A-Za-z0-9_-]+)*)?$/u.test(
        path,
      ))
  )
    throw new MobileError("invalid");
  const target = new URL(path, origin);
  if (target.origin !== origin || target.href !== origin + path) throw new MobileError("invalid");
  return target.href;
}
export function createNavigation(
  workspace: Workspace,
  identity: Identity,
  notifications: Consent,
  open: (url: string) => Promise<unknown>,
) {
  const inbox = async (access: Access, tab: Tab, filter: NoticeTab = "open", next: Inbox["next"] = null) => {
    const value = await loadInbox(access, filter, next);
    return { screen: "inbox", inbox: value, tab } as const;
  };
  const gate = new SessionGate<Screen>(
    identity,
    async (access, signal) => {
      const current = await inbox(access, "approvals");
      // Alerts are optional. Consent is checked separately from the inbox read.
      await notifications.refresh(access, signal);
      return current;
    },
    notifications,
  );
  const handoff = async (path: string | null, signal: AbortSignal) => {
    if (signal.aborted) throw new MobileError("cancelled");
    if (!path) throw new MobileError("missing");
    await open(workspaceUrl(workspace, path));
  };
  return {
    gate,
    list: (tab: Tab, filter: NoticeTab = "open", next: Inbox["next"] = null) =>
      gate.visit((access) => inbox(access, tab, filter, next)),
    notice: (id: string, filter: NoticeTab) =>
      gate.visit(async (access) => ({
        screen: "notice",
        notice: await readNotice(access.request, id),
        filter,
      })),
    openNotice: (shown: Notice) =>
      gate.visit(async (access, signal) => {
        await handoff(await noticeDestination(access.request, shown), signal);
        return inbox(access, "notices");
      }),
    change: (shown: Notice, update: NoticeStateUpdate, filter: NoticeTab) =>
      gate.visit(async (access) => {
        await changeNotice(access.request, shown, update);
        return { ...(await inbox(access, "notices", filter)), noticeChanged: true };
      }),
    review: (row: InboxItem) =>
      gate.visit(async (access) => {
        try {
          return { screen: "review", review: await reviewDecision(access, row) } as const;
        } catch (error) {
          if (!["missing", "changed"].includes(reason(error))) throw error;
          return {
            ...(await inbox(access, "approvals")),
            result: reason(error) === "changed" ? "changed" : "closed",
          };
        }
      }),
    handoff: (shown: Review) =>
      gate.visit(async (access, signal) => {
        await handoff(await handoffReview(access, shown), signal);
        return inbox(access, "approvals");
      }),
    decide: (shown: Review, choice: Choice) =>
      gate.visit(async (access) => {
        let result: DecisionResult;
        try {
          result = await submitDecision(access, shown, choice);
        } catch (error) {
          if (!["missing", "changed"].includes(reason(error))) throw error;
          result = reason(error) === "changed" ? "changed" : "closed";
        }
        return { ...(await inbox(access, "approvals")), result };
      }),
    settings: (mode: "enable" | "disable" | "refresh") => {
      // Turning off is local first. Losing connectivity must not defer opting out.
      if (gate.snapshot().state !== "ready") return Promise.resolve();
      const disable = mode === "disable" ? notifications.disable() : null;
      return gate.visit(async (access, signal) => ({
        screen: "settings",
        status: await (disable ??
          (mode === "enable" ? notifications.enable(access, signal) : notifications.refresh(access, signal))),
      }));
    },
  };
}
