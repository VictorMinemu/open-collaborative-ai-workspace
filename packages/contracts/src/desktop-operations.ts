import { z } from "zod";
import { AccountPoolPreview, AccountPoolView, PoolAlertList } from "./account-pool";
import { AgentCellStatus, AgentList, AllowedModelList, ModelProviderList } from "./agent";
import { AgentCard, AgentCardDecisionRequest } from "./agent-cards";
import { AgentMessagingSettings, AgentMessagingView } from "./agent-chains";
import {
  AgentChatListResponse,
  AgentChatSummary,
  CreateAgentChatRequest,
  CreateAgentChatResponse,
  OriginsResponse,
  PersonalAgentsResponse,
} from "./agent-chats";
import { AgentTemplateLink, AgentTemplateList, AgentTemplatePreview } from "./agent-templates";
import {
  AiChatGrantList,
  AiChatList,
  AiChatListQuery,
  AiChatParticipants,
  AiChatPolicy,
  AiChatShareList,
  AiChatSnapshot,
  AiModelList,
  AiMyUsageReportQuery,
  AiPostedMessageResponse,
  AiShareView,
  AiUsageReport,
  AiUsageReportQuery,
  AiUsageToday,
  AiUserPreferences,
  CreateAiChatRequest,
  SendAiMessageRequest,
  SendAiMessageResponse,
} from "./ai-chat";
import {
  ApprovalDecisionRequest,
  ApprovalDetail,
  ApprovalList,
  ApprovalListQuery,
  ApprovalSummary,
} from "./approvals";
import { InboxList } from "./approvals-inbox";
import { APP_LIMITS, AppFileUpload } from "./apps";
import {
  CreateImportRequest,
  CreateImportResponse,
  ImportListResponse,
  ImportView,
  UndoPreview,
} from "./assistant-import";
import {
  Attachment,
  AttachmentLink,
  AttachmentsConfig,
  PresignUploadRequest,
  PresignUploadResponse,
} from "./attachments";
import {
  Automation,
  AutomationList,
  AutomationListQuery,
  AutomationOptions,
  DigestView,
  ScheduledList,
  ScheduledListQuery,
} from "./automations";
import { BoardCard, BoardCardUpsertedEvent, BoardSnapshot } from "./board";
import { BotCapabilityView, BotGovernanceList, BotPolicyView, MemoryList } from "./bot-capabilities";
import { BrowserSessionList } from "./browser";
import {
  ChannelList,
  ChannelMemberList,
  ChannelSummary,
  CreateDmRequest,
  DmList,
  DmSummary,
  MarkReadRequest,
  Message,
  MessagePage,
  PinnedMessageList,
  PostMessageRequest,
  SavedList,
  ThreadList,
  ThreadReadRequest,
  ThreadResponse,
} from "./chat";
import { ConversationExport } from "./chat-export";
import { Id, Ok } from "./common";
import { ComputerCardAction, ComputerCardAnswer } from "./computers";
import {
  ConnectorProposalAdminView,
  ConnectorProposalList,
  ConnectorSheet,
  MemberAccountShareList,
  MemberConnectorList,
} from "./connectors";
import { DeviceGrantList, DeviceList, ProjectGrantList, ProjectList } from "./device";
import { DICTATION_AUDIO_TYPES, DICTATION_MAX_BYTES, DictationSettings, MyDictation } from "./dictation";
import {
  FileLocator,
  FilePreviewRequest,
  SharedFile,
  SharedFileList,
  SharedFilePage,
  SharedFileVersion,
} from "./file-sharing";
import { TableDocument, TableTextAnswer } from "./file-table";
import {
  MediaUrlAnswer,
  PreviewTokenResponse,
  SavedFile,
  SavedFileList,
  SavedQuota,
  UploadsList,
  UploadsQuery,
} from "./files";
import { FolderDesktopIdentity, FolderDestinations } from "./folder-native";
import { FolderPendingResults, FolderResultDiscard } from "./folder-result";
import { FolderReviewRequest, FolderSessionStatusList, FolderWriteReview } from "./folder-snapshot";
import { FolderCloseRequest } from "./folder-transfer";
import {
  HrAbsenceCalendar,
  HrAbsenceCalendarQuery,
  HrAbsenceList,
  HrAbsenceListQuery,
  HrAbsencePolicyList,
  HrAbsenceTypeList,
  HrMyAbsences,
  HrMyAbsencesQuery,
} from "./hr/absence";
import { HrCalendarList, HrHolidayList } from "./hr/calendar";
import { HrProfileView } from "./hr/profile";
import {
  HrAccess,
  HrGroup,
  HrHistory,
  HrLog,
  HrManagers,
  HrMe,
  HrMonthlyInputs,
  HrMonthProgress,
  HrMonthSummary,
  HrMonthView,
  HrMyPayouts,
  HrPayRoute,
  HrPerson,
  HrPersonListItem,
  HrRaiseRule,
  HrSettings,
  HrTerms,
  Period,
} from "./hr/schemas";
import {
  HrClockRequest,
  HrClockView,
  HrMyTime,
  HrMyTimeQuery,
  HrTimeDayQuery,
  HrTimeDayView,
  HrTimeWeek,
  HrTimeWeekQuery,
} from "./hr/time";
import {
  AcceptInvitationRequest,
  InvitationList,
  MeResponse,
  Profile,
  PublicInvitation,
  ResetPasswordRequest,
  SetupRequest,
} from "./identity";
import {
  PrivateLease,
  PrivateOffer,
  PrivateOpen,
  PrivateStatus,
  PrivateStop,
  PrivateTurn,
} from "./incognito";
import {
  KEY_IMPORT_LIMITS,
  KEY_IMPORT_RECEIPT,
  KEY_IMPORT_SELECTION,
  KeyImportSelection,
} from "./key-import";
import { PrivateHostsSettings, VaultItemList } from "./keychain";
import { FolderList, FolderReduction, FolderView } from "./local-folders";
import { CellPluginList } from "./marketplace";
import { McpServerList } from "./mcp";
import { AudioSegmentClaim, AudioSegmentOptions, MEETING_AUDIO } from "./meetings";
import {
  MemoryFile,
  MemoryFileList,
  MemoryPath,
  MemoryScopeList,
  MemorySearchQuery,
  MemorySearchResult,
} from "./memory";
import { MemoryIndexPage, MemoryIndexQuery } from "./memory-index";
import {
  MessagingAccessSchema,
  MessagingAccounts,
  MessagingDetail,
  MessagingInbox,
  MessagingListQuery,
} from "./messaging";
import {
  MiniAppIndex,
  MiniAppMount,
  MiniAppMountRef,
  MiniAppMountRequest,
  MiniAppRenewed,
  MiniAppRpc,
  MiniAppRpcReply,
} from "./mini-app-api";
import { MiniAppOrigin } from "./mini-app-origin";
import { MiniAppDetails, MiniAppDone, MiniAppDraft, MiniAppDraftHistory } from "./mini-app-review";
import { MiniAppExportRequest } from "./mini-app-sharing";
import {
  Notice,
  NoticeCount,
  NoticeList,
  NoticePreferences,
  NoticeReadQuery,
  NoticeStateUpdate,
  NoticeTab,
  WorkAlertNotice,
} from "./notices";
import {
  MarkNotificationsReadRequest,
  NotificationList,
  NotificationListQuery,
  NotificationPrefs,
} from "./notifications";
import {
  MemberDetail,
  MemberDetailList,
  MemberList,
  OrgUnitList,
  PermissionRuleList,
  UnitMemberList,
} from "./organization";
import { MyPermissions } from "./permissions";
import {
  PersonalExportCancel,
  PersonalExportChoices,
  PersonalExportChoicesQuery,
  PersonalExportCurrent,
  PersonalExportRequest,
  PersonalExportStatus,
} from "./personal-export";
import { PersonalUsage, PersonalUsageQuery } from "./personal-usage";
import { PrivateActionProof } from "./private-action";
import { QuestionAnswerRequest, QuestionAnswerResponse } from "./questions";
import {
  AgentChannelSandboxWriteResponse,
  SANDBOX_LIMITS,
  SandboxFileList,
  SandboxFilePath,
  SandboxFilePreview,
  SandboxRelativePath,
  SandboxStatusView,
} from "./sandbox";
import {
  SearchAiChatsResult,
  SearchCardsResult,
  SearchChannelsResult,
  SearchFilesResult,
  SearchKindQuery,
  SearchMemoryResult,
  SearchMessagesResult,
  SearchOverview,
  SearchPeopleResult,
  SearchSettingsView,
  SearchTextQuery,
} from "./search";
import {
  PostArtifactResultRequest,
  PostArtifactResultResponse,
  SessionArtifactGrantRequest,
  SessionArtifactLink,
  SessionArtifactLinkRequest,
  SessionArtifactList,
  SessionArtifactPublishRequest,
  SessionArtifactRedeemQuery,
  SessionArtifactRevokeRequest,
  SessionArtifactShare,
  SessionArtifactTransferStatus,
} from "./session-artifacts";
import { RuntimeId } from "./session-events";
import {
  RuntimeControls,
  SessionControls,
  SwitchSessionRuntimeRequest,
  UpdateWorkSessionSettingsRequest,
} from "./session-settings";
import {
  CreateSidebarGroupRequest,
  CreateSidebarGroupResponse,
  PlaceSidebarChatRequest,
  SidebarGroupList,
  SidebarState,
  UpdateSidebarGroupRequest,
  UpdateSidebarOrdersRequest,
  UpdateSidebarOrdersResponse,
  UpdateSidebarSectionsRequest,
  UpdateSidebarSectionsResponse,
} from "./sidebar";
import {
  BotSkillsView,
  BuiltinSkillView,
  ExportSkillsRequest,
  SkillAccessView,
  SkillDetailView,
  SkillDiffView,
  SkillDraftCardView,
  SkillFileContentView,
  SkillFileTreeView,
  SkillImportRequest,
  SkillImportView,
  SkillListQuery,
  SkillListResponse,
  SkillReviewRef,
  SkillReviewView,
  SkillUsageView,
  SkillVersionView,
  StartWorkingUploadRequest,
  WorkingCopyView,
  WorkingUploadView,
} from "./skill-store";
import { SkillPath } from "./skills";
import { ToolApprovalAccess, ToolApprovalHistory, ToolApprovalPolicyPage } from "./tool-approvals";
import {
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  WorkLaunchReview,
  WorkLaunchReviewRequest,
} from "./work-launch";
import {
  CreateWorkProjectRequest,
  DeviceFolderList,
  DeviceFolderQuery,
  WorkProjectCreation,
  WorkProjectCreationRequest,
  WorkProjectCreationTargets,
  WorkProjectDetail,
  WorkProjectIndex,
  WorkProjectParents,
  WorkProjectSearchQuery,
} from "./work-projects";
import {
  AssignPreview,
  AssignWorkSessionResult,
  AudiencePeople,
  CancelPromptRequest,
  CreatePromptRequest,
  CreateWorkSessionRequest,
  CreateWorkSessionResult,
  DecideWorkAdmission,
  IssueWorkHostGrant,
  ResolveApprovalRequest,
  RevokeWorkHostGrant,
  StartFromReview,
  UpdatePromptRequest,
  UpdateWorkSessionRequest,
  UpdateWorkSessionVisibilityRequest,
  UpdateWorkSessionVisibilityResult,
  WithdrawWorkAdmission,
  WorkAdmissionList,
  WorkAdmissionStatus,
  WorkApproval,
  WorkCheckoutDecision,
  WorkHistoryPage,
  WorkHistoryQuery,
  WorkHostGrant,
  WorkHostGrantList,
  WorkLaunchStatus,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDetailQuery,
  WorkSessionDiff,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
  WorkSessionFollow,
  WorkSessionList,
  WorkSessionVisibilityView,
  WorkTranscriptPage,
  WorkTranscriptQuery,
} from "./work-session";
import { MemoryPreferences } from "./work-zone-memory";
import { WorkZonePolicyView } from "./work-zone-policy";
import { WorkZoneUserPreferences } from "./work-zone-preferences";

export const WorkspaceViewer = z.strictObject({ sessionId: Id, userId: Id, organizationId: Id });
export type WorkspaceViewer = z.infer<typeof WorkspaceViewer>;
export function workspaceViewerKey({ sessionId, userId, organizationId }: WorkspaceViewer) {
  return [sessionId, userId, organizationId].join(".");
}

interface Operation {
  /** Requires the primary workspace and a checked viewer in this document generation. */
  primary?: true;
  admission?: "start" | "request" | "permissions" | "issue" | "ordinary";
  textDownload?: "memory" | "skill";
  transfer?:
    | "artifact"
    | "archive"
    | "export"
    | "file"
    | "sandbox"
    | "document"
    | "zip"
    | "csv"
    | "source"
    | "turn"
    | "private";
  scope: "member" | "public" | "join";
  reply: z.ZodType;
  body?: z.ZodType;
  query?: z.ZodType;
  /** ADR-0116: an untyped member route. It carries none of the flags above. */
  generic?: true;
  /** ADR-0116: one of the fixed raw-body member uploads. Only main's byte transfer sends it. */
  raw?: RawUpload;
}
export type WorkspaceOperation = Operation;

/** A raw-body member upload: its exact content types, the API's own body limit and any extra headers. */
export interface RawUpload {
  readonly types: readonly string[];
  readonly maxBytes: number;
  /** Requires and forwards a one-use private-action proof. */
  readonly confirmation?: true;
  /** The only extra request headers main forwards, each with its own value schema. */
  readonly headers?: Readonly<Record<string, z.ZodType<string>>>;
}
const member = (reply: z.ZodType, body?: z.ZodType, query?: z.ZodType): Operation => ({
  scope: "member",
  reply,
  body,
  query,
});

const primary = (reply: z.ZodType, body?: z.ZodType, query?: z.ZodType): Operation => ({
  ...member(reply, body, query),
  primary: true,
});

/** Only these member operations use the private launch response checks in main. */
const admission = (
  reply: z.ZodType,
  body?: z.ZodType,
  kind: NonNullable<Operation["admission"]> = "ordinary",
): Operation => ({
  ...primary(reply, body),
  admission: kind,
});

const emptyAction = z.strictObject({});
const cursor = z.string().min(1).max(500).optional();
const list = z.strictObject({ cursor, limit: z.literal("30") });
const seq = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/)
  .optional();
const messages = z
  // 50 is a transcript page; 1 is the newest-message probe of the agent chat menu.
  .strictObject({ limit: z.enum(["1", "50"]), around: Id.optional(), before: seq, after: seq })
  .refine((q) => [q.around, q.before, q.after].filter(Boolean).length <= 1);
const ids = z.string().refine((s) => {
  const parts = s.split(",");
  return parts.length <= 100 && parts.every((id) => Id.safeParse(id).success);
});

const scope = z.strictObject({ scope: z.union([Id, z.literal("org")]) });
const revision = z.string().regex(/^[1-9]\d{0,8}$/);
const fileRef = z.strictObject({
  ref: z
    .string()
    .max(1600)
    .refine((value) => {
      try {
        return FileLocator.safeParse(JSON.parse(value)).success;
      } catch {
        return false;
      }
    }),
});

function transfer(
  kind: NonNullable<Operation["transfer"]>,
  body?: z.ZodType,
  query?: z.ZodType,
  reply: z.ZodType = z.never(),
): Operation {
  return { ...member(reply, body, query), transfer: kind };
}

// Only these operations accept values other than literal segments or UUIDs.
// A skill file path is decoded once and checked by the same schema as web.
function operationTemplate(pathname: string) {
  if (pathname.startsWith("skills/")) {
    const [_, skill, versions, version, files, ...path] = pathname.split("/");
    if (
      skill === "builtin" &&
      versions &&
      /^[a-z0-9][a-z0-9-]{0,63}$/.test(versions) &&
      pathname.split("/").length === 3
    )
      return "skills/builtin/:name";
    if (
      versions === "versions" &&
      version &&
      (version === "working" || revision.safeParse(version).success) &&
      files === "files" &&
      Id.safeParse(skill).success
    ) {
      if (!path.length) return "skills/:id/versions/:version/files";
      try {
        const decoded = path.map((p) => decodeURIComponent(p));
        if (
          decoded.some((p, index) => encodeURIComponent(p) !== path[index] || /[/\\%]/.test(p)) ||
          !SkillPath.safeParse(decoded.join("/")).success
        )
          return null;
        return "skills/:id/versions/:version/files/:file";
      } catch {
        return null;
      }
    }
  }
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(pathname)) return null;
  return pathname
    .split("/")
    .map((part) => {
      if (Id.safeParse(part).success) return ":id";
      if (pathname.startsWith("hr/") && Period.safeParse(part).success) return ":period";
      return part;
    })
    .join("/");
}

// A template parameter consumes exactly one UUID. Every entry names one
// method, route, query, request and response contract. No caller supplies a URL.
const operations = new Map<string, Operation>([
  ["POST setup", { scope: "join", reply: MeResponse, body: SetupRequest.strict() }],
  ["GET invitations/:id", { scope: "public", reply: PublicInvitation }],
  [
    "POST invitations/:id/accept",
    { scope: "join", reply: MeResponse, body: AcceptInvitationRequest.strict() },
  ],
  ["POST password-reset", { scope: "public", reply: Ok, body: ResetPasswordRequest.strict() }],
  ["GET account-pool", member(AccountPoolView)],
  ["GET account-pool/alerts", member(PoolAlertList)],
  [
    "GET account-pool/preview",
    primary(AccountPoolPreview, undefined, z.strictObject({ deviceId: Id, projectId: Id.optional() })),
  ],
  ["GET agent-cell", member(AgentCellStatus)],
  ["GET agent-messaging", member(AgentMessagingSettings)],
  ["GET agent-templates", member(AgentTemplateList)],
  ["GET agent-templates/:id/preview", member(AgentTemplatePreview)],
  ["GET agents/:id/capabilities", member(BotCapabilityView)],
  ["GET agents/:id/files/uploads", member(UploadsList, undefined, UploadsQuery)],
  ["GET agents/:id/imports", member(ImportListResponse)],
  ["GET agents/:id/memories", member(MemoryList)],
  ["GET agents/:id/messaging", member(AgentMessagingView)],
  ["GET agents/:id/sandbox", member(SandboxStatusView)],
  [
    "GET agents/:id/sandbox/files",
    member(SandboxFileList, undefined, z.strictObject({ path: SandboxRelativePath })),
  ],
  [
    "GET agents/:id/sandbox/files/content",
    member(SandboxFilePreview, undefined, z.strictObject({ path: SandboxFilePath })),
  ],
  ["GET agents/:id/scheduled", member(ScheduledList, undefined, ScheduledListQuery.strict())],
  ["GET agents/:id/skills", member(BotSkillsView)],
  ["GET agents/:id/template", member(AgentTemplateLink)],
  ["GET ai-chat/policy", member(AiChatPolicy)],
  ["GET ai-chats/:id/grants", member(AiChatGrantList)],
  ["GET ai-chats/:id/shares", member(AiChatShareList)],
  ["GET ai-shares/:id", member(AiShareView)],
  ["GET ai-usage/report", member(AiUsageReport, undefined, AiUsageReportQuery.strict())],
  ["GET attachments/:id/link", member(AttachmentLink)],
  ["GET automations", member(AutomationList, undefined, AutomationListQuery.strict())],
  ["GET automations/:id", member(Automation)],
  ["GET automations/options", member(AutomationOptions)],
  ["GET boards/:id", member(BoardSnapshot)],
  ["GET boards/:id/cards/:id", member(z.union([BoardCard, BoardCardUpsertedEvent]))],
  ["GET bot-governance", member(BotGovernanceList)],
  ["GET bot-policy", member(BotPolicyView)],
  ["GET browser-sessions", member(BrowserSessionList)],
  ["GET cell-plugins", member(CellPluginList)],
  ["GET connector-proposals/:id", member(ConnectorProposalAdminView)],
  ["GET connectors", member(MemberConnectorList)],
  ["GET connectors/:id", member(ConnectorSheet)],
  ["GET devices/:id/grants", member(DeviceGrantList)],
  ["GET dictation/settings", member(DictationSettings)],
  ["GET digest", member(DigestView)],
  ["POST files/preview-token", member(PreviewTokenResponse, FilePreviewRequest)],
  ["GET files/media", member(MediaUrlAnswer, undefined, fileRef)],
  ["GET files/media/stream", transfer("file", undefined, fileRef)],
  ["GET files/shared", member(SharedFileList, undefined, SharedFilePage)],
  ["GET files/shared/:id", member(SharedFile, undefined, SharedFileVersion)],
  ["GET files/table", member(TableDocument, undefined, fileRef)],
  ["GET files/table/text", member(TableTextAnswer, undefined, fileRef)],
  ["GET hr/absence-policies", member(HrAbsencePolicyList)],
  ["GET hr/absence-types", member(HrAbsenceTypeList)],
  ["GET hr/absences", member(HrAbsenceList, undefined, HrAbsenceListQuery)],
  ["GET hr/absences/calendar", member(HrAbsenceCalendar, undefined, HrAbsenceCalendarQuery)],
  ["GET hr/absences/mine", member(HrMyAbsences, undefined, HrMyAbsencesQuery)],
  ["GET hr/access", member(HrAccess)],
  ["GET hr/calendars", member(HrCalendarList)],
  ["GET hr/calendars/:id/holidays", member(HrHolidayList)],
  ["GET hr/clock", member(HrClockView)],
  ["POST hr/clock", member(HrClockView, HrClockRequest)],
  ["GET hr/groups", member(z.array(HrGroup))],
  ["GET hr/managers", member(HrManagers)],
  ["GET hr/me", member(HrMe)],
  ["GET hr/me/profile", member(HrProfileView)],
  ["GET hr/months", member(z.array(HrMonthSummary))],
  ["GET hr/months/:period", member(HrMonthView)],
  ["GET hr/months/:period/progress", member(HrMonthProgress)],
  ["GET hr/pay-routes", member(z.array(HrPayRoute))],
  ["GET hr/payouts/mine", member(HrMyPayouts)],
  ["GET hr/people", member(z.array(HrPersonListItem))],
  ["GET hr/people/:id", member(HrPerson)],
  ["GET hr/people/:id/history", member(HrHistory)],
  ["GET hr/people/:id/inputs/:period", member(HrMonthlyInputs)],
  ["GET hr/people/:id/log", member(HrLog)],
  ["GET hr/people/:id/profile", member(HrProfileView)],
  ["GET hr/people/:id/terms", member(z.array(HrTerms))],
  ["GET hr/raise-rules", member(z.array(HrRaiseRule), undefined, z.strictObject({ personId: Id }))],
  ["GET hr/settings", member(HrSettings)],
  ["GET hr/time/day", member(HrTimeDayView, undefined, HrTimeDayQuery)],
  ["GET hr/time/mine", member(HrMyTime, undefined, HrMyTimeQuery)],
  ["GET hr/time/week", member(HrTimeWeek, undefined, HrTimeWeekQuery)],
  ["GET imports/:id/undo-preview", member(UndoPreview)],
  ["GET invitations", member(InvitationList)],
  ["GET keychain", member(VaultItemList)],
  ["GET keychain/private-hosts", member(PrivateHostsSettings)],
  ["GET mcp-servers", member(McpServerList)],
  ["GET me/ai-usage/report", member(AiUsageReport, undefined, AiMyUsageReportQuery.strict())],
  ["GET me/ai-usage/today", member(AiUsageToday)],
  ["GET me/connector-proposals", member(ConnectorProposalList)],
  ["GET me/dictation", member(MyDictation)],
  ["GET me/exports", primary(PersonalExportCurrent)],
  ["GET me/exports/choices", primary(PersonalExportChoices, undefined, PersonalExportChoicesQuery)],
  ["POST me/exports", primary(PersonalExportStatus, PersonalExportRequest)],
  ["POST me/exports/:id/cancel", primary(PersonalExportStatus, PersonalExportCancel)],
  // Only a status read can open the save operation. Main alone requests and
  // consumes the receipt. A form body is never valid in a workspace IPC call.
  ["GET me/exports/:id", { ...primary(PersonalExportStatus), transfer: "archive" }],
  ["POST me/exports/:id/receipt", { ...primary(z.never(), PersonalExportCancel), transfer: "archive" }],
  ["POST me/exports/:id/download", { ...primary(z.never(), z.never()), transfer: "archive" }],
  ["GET me/notice-preferences", member(NoticePreferences)],
  ["GET me/preferences", member(MemoryPreferences)],
  ["GET me/saved-files", member(SavedFileList)],
  ["GET me/saved-files/:id", member(SavedFile)],
  ["GET me/saved-files/:id/link", member(AttachmentLink)],
  ["GET me/saved-files/quota", member(SavedQuota)],
  ["GET me/usage", member(PersonalUsage, undefined, PersonalUsageQuery)],
  ["GET member-account-shares", member(MemberAccountShareList)],
  ["GET members/:id", member(MemberDetail)],
  ["GET memory/files/:id", member(MemoryFile)],
  ["GET memory/scopes", member(MemoryScopeList)],
  [
    "GET memory/scopes/:id/file",
    { ...member(MemoryFile, undefined, z.strictObject({ path: MemoryPath })), textDownload: "memory" },
  ],
  ["GET memory/scopes/:id/files", member(MemoryFileList)],
  ["GET memory/scopes/:id/index", member(MemoryIndexPage, undefined, MemoryIndexQuery)],
  ["GET memory/search", member(MemorySearchResult, undefined, MemorySearchQuery.strict())],
  ["GET messaging/access", member(MessagingAccessSchema)],
  ["GET messaging/accounts", member(MessagingAccounts)],
  ["GET messaging/threads", member(MessagingInbox, undefined, MessagingListQuery)],
  ["GET messaging/threads/:id", member(MessagingDetail, undefined, z.strictObject({ cursor }))],
  ["GET mini-apps", member(MiniAppIndex)],
  ["POST mini-apps/:id/mounts", member(MiniAppMount, MiniAppMountRequest)],
  ["POST mini-apps/:id/renew", member(MiniAppRenewed, MiniAppMountRef)],
  ["POST mini-apps/:id/close", member(MiniAppDone, MiniAppMountRef)],
  ["POST mini-apps/:id/rpc", member(MiniAppRpcReply, MiniAppRpc)],
  ["GET mini-apps/:id", member(MiniAppDetails)],
  ["GET mini-apps/drafts", member(MiniAppDraftHistory)],
  ["GET mini-apps/drafts/:id", member(MiniAppDraft)],
  ["GET model-providers", member(ModelProviderList)],
  ["GET models", member(AllowedModelList)],
  ["GET permission-rules", member(PermissionRuleList)],
  ["GET search", member(SearchOverview, undefined, SearchTextQuery.strict())],
  ["GET search/ai-chats", member(SearchAiChatsResult, undefined, SearchKindQuery.strict())],
  ["GET search/cards", member(SearchCardsResult, undefined, SearchKindQuery.strict())],
  ["GET search/channels", member(SearchChannelsResult, undefined, SearchKindQuery.strict())],
  ["GET search/files", member(SearchFilesResult, undefined, SearchKindQuery.strict())],
  ["GET search/memory", member(SearchMemoryResult, undefined, SearchKindQuery.strict())],
  ["GET search/messages", member(SearchMessagesResult, undefined, SearchKindQuery.strict())],
  ["GET search/people", member(SearchPeopleResult, undefined, SearchKindQuery.strict())],
  ["GET search/settings", member(SearchSettingsView)],
  ["GET skill-drafts/:id", member(SkillDraftCardView)],
  ["POST skill-drafts/:id/undo", member(SkillDraftCardView)],
  ["GET skill-imports/:id", member(SkillImportView)],
  ["GET skill-reviews/:id", member(SkillReviewView)],
  ["GET skill-reviews/by-approval/:id", member(SkillReviewRef)],
  ["GET skills", member(SkillListResponse, undefined, SkillListQuery)],
  ["GET skills/:id", member(SkillDetailView, undefined, z.strictObject({ v: revision.optional() }))],
  ["GET skills/:id/access", member(SkillAccessView)],
  ["GET skills/:id/diff", member(SkillDiffView, undefined, z.strictObject({ from: revision, to: revision }))],
  ["GET skills/:id/usage", member(SkillUsageView)],
  ["GET skills/:id/versions", member(z.array(SkillVersionView))],
  ["GET skills/:id/versions/:version/files", member(SkillFileTreeView)],
  [
    "GET skills/:id/versions/:version/files/:file",
    { ...member(SkillFileContentView), textDownload: "skill" },
  ],
  ["GET skills/:id/working", member(WorkingCopyView)],
  // ADR-0116: the presigned PUT becomes a main-held upload ticket, like the other object uploads.
  ["POST skills/:id/working/upload", member(WorkingUploadView, StartWorkingUploadRequest)],
  ["GET skills/builtin/:name", member(BuiltinSkillView)],
  ["GET tool-approval-policies", member(ToolApprovalPolicyPage, undefined, scope)],
  ["GET tool-approval-policies/access", member(ToolApprovalAccess)],
  ["GET tool-approval-policies/history", member(ToolApprovalHistory, undefined, scope.extend({ cursor }))],
  ["GET units/:id/members", member(UnitMemberList)],
  ["GET work-zone-policy", member(WorkZonePolicyView)],

  // The bridge recognizes these byte responses separately. Ordinary JSON
  // operations and renderer-provided origin, cookie or authorization fields are
  // never forwarded to the byte transport.
  ["POST conversations/:id/attachments", member(PresignUploadResponse, PresignUploadRequest.strict())],
  ["POST attachments/:id/complete", member(Attachment)],
  ["POST agents/:id/imports", member(CreateImportResponse, CreateImportRequest)],
  ["POST imports/:id/uploaded", member(ImportView)],
  [
    "POST skill-imports",
    member(z.strictObject({ importId: Id, upload: AttachmentLink.optional() }), SkillImportRequest),
  ],
  ["POST skill-imports/:id/uploaded", member(SkillImportView)],
  ["GET imports/:id", member(ImportView)],
  ["POST conversations/:id/export", transfer("export", ConversationExport)],
  [
    "GET agents/:id/sandbox/files/download",
    transfer("file", undefined, z.strictObject({ path: SandboxFilePath })),
  ],
  [
    "POST agents/:id/sandbox/files/upload",
    transfer(
      "sandbox",
      z.instanceof(Uint8Array).refine((v) => v.byteLength <= SANDBOX_LIMITS.uploadMaxBytes),
      z.strictObject({
        path: SandboxRelativePath,
        name: SandboxFilePath.refine((v) => !v.includes("/") && !v.startsWith("..")),
        replace: z.enum(["0", "1"]),
      }),
      AgentChannelSandboxWriteResponse,
    ),
  ],
  ["GET apps/:id/files/:id/download", transfer("file")],
  ["GET files/shared/:id/download", transfer("file", undefined, SharedFileVersion)],
  // Main redeems a member attachment link here. The API rechecks the reader and audits the download.
  ["GET attachments/:id/download", transfer("file", undefined, z.strictObject({ content: z.literal("1") }))],
  ["GET files/document", transfer("document", undefined, fileRef)],
  ["GET skills/:id/export", transfer("zip", undefined, z.strictObject({ seq: revision.optional() }))],
  ["POST skills/export", transfer("zip", ExportSkillsRequest)],
  ["GET mini-apps/drafts/:id/source", transfer("source")],
  ["POST mini-apps/:id/export", transfer("csv", MiniAppExportRequest)],
  ["GET me/incognito", transfer("private", undefined, undefined, PrivateOffer)],
  ["POST me/incognito/open", transfer("private", PrivateOpen, undefined, PrivateLease)],
  ["POST me/incognito/status", transfer("private", PrivateStatus, undefined, PrivateLease)],
  ["POST me/incognito/stop", transfer("private", PrivateStop, undefined, PrivateLease)],
  ["POST me/incognito/end", transfer("private", PrivateStatus, undefined, PrivateLease)],
  ["POST me/incognito/turn", transfer("turn", PrivateTurn)],
  ["GET me/permissions", member(MyPermissions)],
  ["GET units", member(OrgUnitList)],
  ["GET channels", member(ChannelList)],
  ["GET channels/:id", member(ChannelSummary)],
  ["GET channels/:id/members", member(ChannelMemberList)],
  ["GET dms", member(DmList)],
  ["POST dms", member(DmSummary, CreateDmRequest.strict())],
  ["GET conversations/:id/messages", member(MessagePage, undefined, messages)],
  ["POST conversations/:id/messages", member(Message, PostMessageRequest)],
  ["GET conversations/:id/pins", member(PinnedMessageList)],
  ["POST conversations/:id/read", member(Ok, MarkReadRequest.strict())],
  ["GET messages/:id/thread", member(ThreadResponse)],
  ["GET threads", member(ThreadList, undefined, list)],
  ["POST threads/:id/read", member(Ok, ThreadReadRequest.strict())],
  ["GET saved", member(SavedList, undefined, list)],
  ["GET agents", member(AgentList)],
  ["GET agents/personal", member(PersonalAgentsResponse)],
  [
    "GET agents/:id/chats",
    member(
      AgentChatListResponse,
      undefined,
      z.strictObject({ archived: z.enum(["true", "false"]), cursor, ids: ids.optional() }),
    ),
  ],
  ["GET agent-chats/:id", member(AgentChatSummary)],
  ["POST agents/:id/chats", member(CreateAgentChatResponse, CreateAgentChatRequest)],
  ["GET origins", member(OriginsResponse, undefined, z.strictObject({ ids }))],
  ["GET ai-chats", member(AiChatList, undefined, AiChatListQuery.strict())],
  ["GET ai-chats/:id", member(AiChatSnapshot)],
  ["GET ai-chats/:id/participants", member(AiChatParticipants)],
  ["GET ai-chat/models", member(AiModelList)],
  ["GET me/ai-preferences", member(AiUserPreferences)],
  ["POST ai-chats", member(SendAiMessageResponse, CreateAiChatRequest.strict())],
  [
    "POST ai-chats/:id/messages",
    member(z.union([SendAiMessageResponse, AiPostedMessageResponse]), SendAiMessageRequest.strict()),
  ],
  ["POST ai-chats/:id/read", member(Ok, MarkReadRequest.strict())],
  ["GET approvals-inbox", member(InboxList)],
  ["GET approvals", member(ApprovalList, undefined, ApprovalListQuery.strict())],
  ["GET approvals/:id", member(ApprovalDetail)],
  ["POST approvals/:id/decision", member(ApprovalSummary, ApprovalDecisionRequest.strict())],
  // A card (skill draft, automation, memory or approval mirror) is decided by the chat module for the
  // cookie owner, with the same action hash, one-use and approver checks as the web client.
  ["GET cards/:id", member(AgentCard)],
  ["POST cards/:id/decision", member(AgentCard, AgentCardDecisionRequest)],
  ["POST cards/:id/answer", member(QuestionAnswerResponse, QuestionAnswerRequest)],
  // ADR-0185: the owner connects a computer or chooses a folder from their agent's card.
  ["POST cards/:id/computer", member(ComputerCardAnswer, ComputerCardAction)],
  ["GET notifications", member(NotificationList, undefined, NotificationListQuery.strict())],
  ["POST notifications/read", member(Ok, MarkNotificationsReadRequest.strict())],
  ["GET me/notices", member(NoticeList, undefined, z.strictObject({ tab: NoticeTab, cursor }))],
  ["GET me/notices/:id", member(Notice, undefined, NoticeReadQuery)],
  ["PATCH me/notices/:id", member(Notice, NoticeStateUpdate)],
  ["GET me/profile", member(Profile)],
  ["GET me/notices/count", member(NoticeCount)],
  ["GET notification-prefs", member(NotificationPrefs)],
  ["GET members", member(z.union([MemberDetailList, MemberList]))],
  ["GET devices", member(DeviceList)],
  // ADR-0128: the folders on one of the person's own computers, to make a project of one of them.
  ["GET devices/:id/folders", primary(DeviceFolderList, undefined, DeviceFolderQuery)],
  ["GET local-folders", member(FolderList)],
  ["GET local-folders/desktop/:id", member(FolderDesktopIdentity)],
  ["GET local-folders/:id/destinations", member(FolderDestinations)],
  ["GET local-folders/sessions", member(FolderSessionStatusList)],
  [
    "GET local-folders/results",
    member(FolderPendingResults, undefined, z.strictObject({ originDeviceId: Id })),
  ],
  ["PATCH local-folders/:id", member(FolderView, FolderReduction)],
  ["POST local-folders/review", member(FolderWriteReview, FolderReviewRequest)],
  ["POST local-folders/sessions/:id/close", member(Ok, FolderCloseRequest)],
  ["POST local-folders/results/:id/discard", member(Ok, FolderResultDiscard)],
  ["GET projects", member(ProjectList)],
  ["GET projects/:id/grants", member(ProjectGrantList)],
  ["GET attachments/config", member(AttachmentsConfig)],
  ["GET me/work-zone-preferences", member(WorkZoneUserPreferences)],
  ["GET me/sidebar", member(SidebarState)],
  ["PATCH me/sidebar/sections", member(UpdateSidebarSectionsResponse, UpdateSidebarSectionsRequest)],
  ["PATCH me/sidebar/orders", member(UpdateSidebarOrdersResponse, UpdateSidebarOrdersRequest)],
  ["POST me/sidebar/groups", member(CreateSidebarGroupResponse, CreateSidebarGroupRequest)],
  ["PATCH me/sidebar/groups/:id", member(SidebarGroupList, UpdateSidebarGroupRequest)],
  ["DELETE me/sidebar/groups/:id", member(SidebarGroupList)],
  ["PUT me/sidebar/placements/:id", member(SidebarGroupList, PlaceSidebarChatRequest)],
  ["GET work-projects", member(WorkProjectIndex)],
  ["GET work-projects/parents", member(WorkProjectParents)],
  ["GET work-projects/creation-targets", primary(WorkProjectCreationTargets)],
  ["POST work-projects/creations", primary(WorkProjectCreation, WorkProjectCreationRequest)],
  ["GET work-projects/creations/:id", primary(WorkProjectCreation)],
  ["POST work-projects", primary(WorkProjectDetail, CreateWorkProjectRequest)],
  ["GET work-projects/:id", member(WorkProjectDetail)],
  ["GET work-sessions", member(WorkSessionList)],
  ["POST work-sessions/launch-review", primary(WorkLaunchReview, WorkLaunchReviewRequest)],
  ["GET projects/:id/audience/people", primary(AudiencePeople, undefined, WorkProjectSearchQuery.strict())],
  ["GET work-sessions/origins/:id", primary(WorkLaunchRefresh)],
  ["POST work-sessions/origins/:id/open", primary(WorkLaunchOpen, WorkLaunchAction)],
  ["GET work-sessions/history", member(WorkHistoryPage, undefined, WorkHistoryQuery)],
  ["GET work-sessions/:id/transcript", member(WorkTranscriptPage, undefined, WorkTranscriptQuery)],
  // Permit registered projects and exact confirmations. Scratch is a separate flow.
  [
    "POST work-sessions",
    admission(
      CreateWorkSessionResult,
      z.union([CreateWorkSessionRequest.options[0].strict(), StartFromReview]),
      "start",
    ),
  ],
  ["GET work-admissions", admission(WorkAdmissionList)],
  ["GET work-admissions/by-operation/:id", admission(WorkLaunchStatus)],
  ["GET work-admissions/:id", admission(WorkAdmissionStatus, undefined, "request")],
  ["DELETE work-admissions/:id", admission(Ok, WithdrawWorkAdmission)],
  ["POST work-admissions/:id/decision", admission(Ok, DecideWorkAdmission)],
  ["GET devices/:id/work-host-grants", admission(WorkHostGrantList, undefined, "permissions")],
  ["POST devices/:id/work-host-grants", admission(WorkHostGrant, IssueWorkHostGrant, "issue")],
  ["DELETE devices/:id/work-host-grants/:id", admission(Ok, RevokeWorkHostGrant)],
  ["POST work-sessions/:id/checkout", member(WorkSession, WorkCheckoutDecision)],
  ["POST work-sessions/:id/prompts", member(WorkPrompt, CreatePromptRequest.strict())],
  [
    "PATCH work-sessions/:id/prompts/:id",
    member(
      Ok,
      UpdatePromptRequest.refine((p) => !!p.operationId),
    ),
  ],
  ["DELETE work-sessions/:id/prompts/:id", member(Ok, CancelPromptRequest)],
  ["POST work-sessions/:id/prompts/:id/steer", member(WorkPrompt, CancelPromptRequest)],
  ["GET work-sessions/:id", member(WorkSessionDetail, undefined, WorkSessionDetailQuery)],
  ["POST work-sessions/:id/approvals/:id", primary(WorkApproval, ResolveApprovalRequest)],
  ["PATCH work-sessions/:id", primary(WorkSession, UpdateWorkSessionRequest)],
  ["POST work-sessions/:id/archive", primary(Ok, emptyAction)],
  ["GET work-sessions/:id/assign", primary(AssignPreview)],
  ["POST work-sessions/:id/assign", primary(AssignWorkSessionResult, emptyAction)],
  ["POST work-sessions/:id/settle", primary(WorkSession, emptyAction)],
  ["POST work-sessions/:id/unsettle", primary(WorkSession, emptyAction)],
  ["GET work-sessions/:id/visibility", primary(WorkSessionVisibilityView)],
  [
    "GET work-sessions/:id/visibility/people",
    primary(AudiencePeople, undefined, WorkProjectSearchQuery.strict()),
  ],
  [
    "PUT work-sessions/:id/visibility",
    primary(UpdateWorkSessionVisibilityResult, UpdateWorkSessionVisibilityRequest),
  ],
  [
    "GET work-sessions/:id/artifacts",
    primary(SessionArtifactList, undefined, z.strictObject({ sharing: z.literal("true").optional() })),
  ],
  ["POST work-sessions/:id/artifacts", primary(SessionArtifactTransferStatus, SessionArtifactPublishRequest)],
  ["GET work-sessions/:id/artifacts/transfers/:id", primary(SessionArtifactTransferStatus)],
  ["POST work-sessions/:id/artifacts/:id/shares", primary(SessionArtifactShare, SessionArtifactGrantRequest)],
  [
    "DELETE work-sessions/:id/artifacts/:id/shares",
    primary(SessionArtifactShare, SessionArtifactRevokeRequest),
  ],
  [
    "POST work-sessions/:id/artifacts/:id/result",
    primary(PostArtifactResultResponse, PostArtifactResultRequest),
  ],
  // These requests require the authenticated workspace marker on the API. In
  // main only the link operation can start a transfer. Its reply stays private.
  [
    "POST work-sessions/:id/artifacts/:id/links",
    { ...primary(SessionArtifactLink, SessionArtifactLinkRequest), transfer: "artifact" },
  ],
  [
    "GET work-artifacts/redeem",
    { ...primary(z.never(), undefined, SessionArtifactRedeemQuery), transfer: "artifact" },
  ],
  [
    "GET work-artifacts/validate",
    { ...primary(z.never(), undefined, SessionArtifactRedeemQuery), transfer: "artifact" },
  ],
  ["POST work-sessions/:id/files/lookup", member(WorkSessionFileLookupResult, WorkSessionFileLookupRequest)],
  ["PUT work-sessions/:id/follow", primary(WorkSessionFollow, WorkLaunchAction)],
  ["DELETE work-sessions/:id/follow", primary(WorkSessionFollow, WorkLaunchAction)],
  ["GET work-sessions/:id/controls", member(SessionControls)],
  ["GET work-sessions/:id/diff", member(WorkSessionDiff)],
  [
    "GET work-zone/controls",
    member(
      RuntimeControls,
      undefined,
      z.strictObject({ deviceId: Id, runtime: RuntimeId, projectId: Id.optional() }),
    ),
  ],
  ["PATCH work-sessions/:id/settings", member(WorkSession, UpdateWorkSessionSettingsRequest.strict())],
  ["PUT work-sessions/:id/runtime", member(WorkSession, SwitchSessionRuntimeRequest)],
  [
    "POST work-sessions/:id/interrupt",
    member(Ok, z.strictObject({ expectedActivePromptId: Id, expectedAttemptId: Id })),
  ],
]);

// Private local selections. The caller cannot supply a viewer URL.
const viewerInfo = member(MiniAppOrigin.nullable());
const viewerOpen = member(MiniAppOrigin.nullable(), z.strictObject({ correlation: z.uuidv4() }));

/**
 * ADR-0116: API routes the installed workspace never reaches through the generic member operation, relative to
 * `/api/v1/`. Typed public and join operations above stay typed. A `prefix` entry covers the path itself and
 * everything below it; an `exact` entry only the path. apps/api/src/installed-pass-through.int.test.ts proves over
 * the live route registry of a stack with every optional route family on (external MCP, the mini-app viewer and
 * public origins) that every public, cell, device and MCP route and every provider callback is covered, and that no
 * entry is stale.
 */
export const WORKSPACE_GENERIC_DENYLIST: readonly {
  readonly match: "prefix" | "exact";
  readonly path: string;
  readonly reason: string;
}[] = Object.freeze([
  { match: "prefix", path: "runtime", reason: "Local Runtime downloads and device-token routes." },
  { match: "prefix", path: "model-proxy", reason: "Device-token model proxy for Work Zone runtimes." },
  { match: "prefix", path: "devices/enroll", reason: "Public device enrollment with a one-use code." },
  { match: "prefix", path: "devices/enrollments", reason: "Device enrollment codes stay in the web UI." },
  {
    match: "prefix",
    path: "devices/pairings",
    reason: "Device-code pairing (public and approval) stays on the web.",
  },
  { match: "prefix", path: "devices/challenge", reason: "Public device proof challenge." },
  { match: "prefix", path: "devices/rotate", reason: "Device-token key rotation." },
  { match: "prefix", path: "devices/token", reason: "Device-token issuance." },
  {
    match: "prefix",
    path: "devices/legacy-upgrade",
    reason: "A v0.6.8 device binds its own key with its token (ADR-0110).",
  },
  { match: "exact", path: "connectors/oauth/callback", reason: "Provider redirect, answered in a browser." },
  {
    match: "exact",
    path: "connectors/advanced/callback",
    reason: "Advanced connection provider redirect, answered in a browser.",
  },
  {
    match: "prefix",
    path: "me/external-mcp/callback",
    reason: "Provider redirect for external MCP linking, answered in a browser.",
  },
  {
    match: "exact",
    path: "ocw-mcp",
    reason: "External MCP resource, bearer-authenticated (OCW_MCP_EXTERNAL).",
  },
  {
    match: "prefix",
    path: "mini-apps/viewer",
    reason: "Public mini-app viewer document on its own origin (OCW_APP_VIEWER_ORIGIN).",
  },
  { match: "exact", path: "connectors/oauth/client-metadata.json", reason: "Public OAuth client metadata." },
  {
    match: "exact",
    path: "files/preview",
    reason: "Cookie-less preview frame fetch with a capability token.",
  },
  {
    match: "exact",
    path: "apps/frame",
    reason: "Cookie-less mini app page with a capability token (ADR-0173).",
  },
  { match: "prefix", path: "hooks", reason: "Public signed webhooks from other apps." },
  { match: "exact", path: "native-notices/retire", reason: "Public one-use notice retirement after logout." },
  { match: "exact", path: "me", reason: "The installation identity check is a fixed auth request." },
  {
    match: "prefix",
    path: "setup",
    reason: "Setup status and first setup are fixed auth and join requests.",
  },
  { match: "prefix", path: "auth", reason: "Fixed installation auth requests only." },
  { match: "prefix", path: "password-reset", reason: "Public password reset requests stay fixed." },
  { match: "prefix", path: "work-prompt-origins", reason: "Only main creates prompt-origin challenges." },
]);

const genericMember: Operation = Object.freeze({ scope: "member", generic: true, reply: z.unknown() });

const upload = (types: readonly string[], maxBytes: number) => ({ types, maxBytes });
const meetingCap = Math.min(DICTATION_MAX_BYTES, MEETING_AUDIO.header + 2 * MEETING_AUDIO.partFrames);
const durationQuery = z.strictObject({ durationMs: z.string().regex(/^[1-9][0-9]{0,8}$/) });
const importHeaders = {
  [KEY_IMPORT_RECEIPT]: z.uuid(),
  [KEY_IMPORT_SELECTION]: z
    .string()
    .max(4096)
    .refine((value) => KeyImportSelection.safeParse(value.split(",")).success),
};
type RawMatch = (pathname: string, query: Record<string, string>) => boolean;
const rawUpload = (match: RawMatch, raw: RawUpload) => ({
  match,
  op: Object.freeze({ ...genericMember, raw: Object.freeze(raw) }) as Operation,
});
/** The fixed raw-body member uploads (ADR-0116, amending D-A3). Anything else with a raw body stays typed. */
const rawUploads = [
  rawUpload(
    (p, q) => p === "me/dictation" && durationQuery.safeParse(q).success,
    upload(DICTATION_AUDIO_TYPES, DICTATION_MAX_BYTES),
  ),
  rawUpload(
    (p, q) => {
      const [me, meetings, audio, id, segments, part, requestKey, ...rest] = p.split("/");
      return (
        me === "me" &&
        meetings === "meetings" &&
        audio === "audio" &&
        segments === "segments" &&
        !rest.length &&
        AudioSegmentClaim.safeParse({ id, part, requestKey }).success &&
        AudioSegmentOptions.safeParse(q).success
      );
    },
    upload(["audio/wav"], meetingCap),
  ),
  rawUpload(
    (p, q) => p === "keychain/import/preview" && !Object.keys(q).length,
    upload(["application/octet-stream"], KEY_IMPORT_LIMITS.inputBytes),
  ),
  rawUpload((p, q) => p === "keychain/import/confirm" && !Object.keys(q).length, {
    ...upload(["application/octet-stream"], KEY_IMPORT_LIMITS.inputBytes),
    confirmation: true,
    headers: importHeaders,
  }),
  // A photo or a file for a mini app's row (ADR-0173).
  rawUpload(
    (p, q) => {
      const [apps, id, files, ...rest] = p.split("/");
      return (
        apps === "apps" &&
        files === "files" &&
        !rest.length &&
        Id.safeParse(id).success &&
        AppFileUpload.safeParse(q).success
      );
    },
    upload(["application/octet-stream"], APP_LIMITS.fileBytes),
  ),
];

const UUID_SEGMENT = (part: string) => Id.safeParse(part).success;
const shape = (template: string) => template.split("/");
/** Templates whose special handling (primary, admission, transfer, text download) must never be bypassed. */
const typedOnly = [
  ...new Set(
    [...operations]
      .filter(([, op]) => op.primary || op.admission || op.transfer || op.textDownload)
      .map(([key]) => key.slice(key.indexOf(" ") + 1)),
  ),
].map(shape);
const typedOnlyPrefixes = ["me/exports", "me/incognito", "work-artifacts"];
const matchesShape = (segments: string[], template: string[]) =>
  segments.length === template.length &&
  template.every((part, i) => part === ":id" || part === ":period" || part === segments[i]);

function canonicalQuery(query: string | undefined, max: number): Record<string, string> | null {
  if (query === undefined) return {};
  const params = new URLSearchParams(query);
  if (
    params.size > max ||
    (params.toString() !== query &&
      Array.from(params, ([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&") !== query)
  )
    return null;
  for (const key of params.keys()) if (params.getAll(key).length !== 1) return null;
  return Object.fromEntries(params);
}

function denied(pathname: string) {
  return WORKSPACE_GENERIC_DENYLIST.some(({ match, path }) =>
    match === "exact" ? pathname === path : pathname === path || pathname.startsWith(`${path}/`),
  );
}

/** ADR-0116: the generic member fallback. Called only after no typed operation matched. */
function genericOperation(method: string, pathname: string, query: string | undefined): Operation | null {
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) return null;
  const params = canonicalQuery(query, 32);
  if (!params) return null;
  const decoded: string[] = [];
  for (const part of pathname.split("/")) {
    if (!/^[A-Za-z0-9._~%:@-]+$/.test(part)) return null;
    let value: string;
    try {
      value = decodeURIComponent(part);
    } catch {
      return null;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
    if (value === "." || value === ".." || /[/\\\u0000-\u001f\u007f]/.test(value)) return null;
    decoded.push(value);
  }
  const lower = decoded.map((part) => part.toLowerCase());
  const plain = lower.join("/");
  if (denied(plain)) return null;
  if (typedOnlyPrefixes.some((prefix) => plain === prefix || plain.startsWith(`${prefix}/`))) return null;
  if (lower[0] === "skills" && lower[2] === "versions" && lower[4] === "files") return null;
  // A signed storage URL never reaches the renderer: any spelling of the working-copy upload is typed only.
  if (lower[0] === "skills" && lower[2] === "working" && lower[3] === "upload") return null;
  if (typedOnly.some((template) => matchesShape(lower, template))) return null;
  const template = decoded
    .map((part) => {
      if (UUID_SEGMENT(part)) return ":id";
      if (lower[0] === "hr" && Period.safeParse(part).success) return ":period";
      return part;
    })
    .join("/");
  // A typed entry for this method and shape exists, but the request failed it.
  if (operations.has(`${method} ${template}`) || operations.has(`${method} ${template.toLowerCase()}`))
    return null;
  const raw = method === "POST" ? rawUploads.find((upload) => upload.match(pathname, params)) : undefined;
  return raw?.op ?? genericMember;
}

export function workspaceOperation(method: string, path: string): Operation | null {
  if (path === "/workspace/viewer")
    return method === "GET" ? viewerInfo : method === "POST" ? viewerOpen : null;
  if (typeof path !== "string" || path.length > 2048 || !path.startsWith("/api/v1/") || path.includes("#"))
    return null;
  const [pathname, query, ...tail] = path.slice(8).split("?");
  if (!pathname || tail.length || query === "") return null;
  const template = operationTemplate(pathname);
  // A skill version file path that fails its own grammar never falls back (genericOperation refuses that family).
  if (!template) return genericOperation(method, pathname, query);
  if (
    (template === "work-sessions/:id/follow" ||
      template === "work-sessions/:id/transcript" ||
      template === "work-sessions/:id/files/lookup") &&
    pathname !== pathname.toLowerCase()
  )
    return null;
  const operation = operations.get(`${method} ${template}`);
  if (!operation) return genericOperation(method, pathname, query);
  if (operation.primary && pathname !== pathname.toLowerCase()) return null;
  if (!operation.query) return query === undefined ? operation : null;
  const params = canonicalQuery(query, 12);
  if (!params || !operation.query.safeParse(params).success) return null;
  if (method === "GET" && template === "me/notices/:id" && "workAlert" in params)
    return member(WorkAlertNotice, undefined, NoticeReadQuery);
  return operation;
}

/** True when a typed operation exists for this method and path shape, whatever its query (coverage guards). */
export function typedWorkspaceRoute(method: string, path: string): boolean {
  if (!path.startsWith("/api/v1/")) return false;
  const template = operationTemplate(path.slice(8).split("?")[0] ?? "");
  return !!template && operations.has(`${method} ${template}`);
}

const jsonBody = (input: { contentType?: string; body?: unknown }) =>
  input.contentType === "application/json";

export const WorkspaceOperationRequest = z
  .strictObject({
    method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
    path: z.string().max(2048),
    contentType: z.string().max(128).optional(),
    body: z.unknown().optional(),
    viewer: WorkspaceViewer.optional(),
    /** A one-use private-action proof, sent as the confirmation header of a member request. */
    confirmation: PrivateActionProof.shape.proof.optional(),
  })
  .refine((input) => {
    const op = workspaceOperation(input.method, input.path);
    if (!op || (op.scope === "member") !== !!input.viewer) return false;
    if (input.confirmation !== undefined && (op.scope !== "member" || op.transfer)) return false;
    const empty = !("contentType" in input || "body" in input);
    if (op.raw) {
      const bytes = input.body;
      return (
        !empty &&
        op.raw.types.includes(input.contentType ?? "") &&
        bytes instanceof Uint8Array &&
        bytes.byteLength > 0 &&
        bytes.byteLength <= op.raw.maxBytes &&
        (input.confirmation === undefined || !!op.raw.confirmation)
      );
    }
    if (op.generic) {
      if (empty) return true;
      if (!jsonBody(input) || !("body" in input)) return false;
      return (
        input.body === null ||
        (!(input.body instanceof Uint8Array) &&
          ["object", "string", "number", "boolean"].includes(typeof input.body))
      );
    }
    if (!op.body) return empty;
    if (empty && op.reply === WorkSessionFollow) return true;
    if (op.reply === WorkLaunchOpen) {
      const action = WorkLaunchAction.safeParse(input.body);
      return (
        input.contentType === "application/json" &&
        action.success &&
        action.data.origin.messageId === input.path.split("/")[5]
      );
    }
    return (
      input.contentType === (op.transfer === "sandbox" ? "application/octet-stream" : "application/json") &&
      op.body.safeParse(input.body).success
    );
  });
