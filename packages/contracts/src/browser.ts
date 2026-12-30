import { z } from "zod";
import { AgentCardRoute } from "./agent-card-route";
import { Id, IsoDateTime, RelativePath } from "./common";
import { BrowserSandboxMode } from "./sandbox";

/**
 * Bot browsers and the live view (Phase 07.8, D-05…D-08, D-11…D-14, BRW-01…04). One bounded schema per payload the API,
 * the OpenClaw plugin and the web exchange: the Agent Channel browser bodies (model-written, untrusted), the live-view
 * frames (a person's browser), the sign-in card link, browser sessions and the bot page's Browser tab.
 *
 * P-07: there is no page-script, DOM, cookie, storage, HAR or network-log surface. The model acts only on opaque refs
 * from the agent's redacted snapshot, never on a selector or a script, and every body is strict so an extra key is
 * refused, not ignored. Imports `common` and the leaf `agent-card-route` only (never 07.8-01's sandbox files);
 * `agent-cards.ts` re-exports this file so the package index stays 07.8-01's alone during the parallel wave.
 */

/** Every accepted default of D-06…D-08 and D-12 as one named constant. */
export const BROWSER_LIMITS = {
  /** Live-view screencast ceiling (frames per second, drop-on-slow). */
  fps: 8,
  /** The ceiling while a person controls the page (ADR-0153): a click or a key shows within one 50 ms window. */
  controlFps: 20,
  frameWidth: 960,
  frameHeight: 600,
  expandedWidth: 1280,
  expandedHeight: 800,
  jpegQuality: 55,
  /** A context with no activity is closed after this. */
  idleStopMinutes: 5,
  /** A context is held this long while a sign-in card or a browser-action approval waits (R9). */
  holdMinutes: 15,
  /** A browser-action approval expires with the held page (R8). */
  approvalPendingMinutes: 15,
  /**
   * How far ahead the row of a takeover lease is written. ADR-0153: the live view that holds it writes it again while
   * its holder's socket is connected, so this bounds a lease whose API instance died, not a person who is watching.
   */
  takeoverMinutes: 10,
  /** ADR-0153: with the view open, control ends after this without input. The view warns from the next value on. */
  openViewIdleMinutes: 60,
  openViewWarnMinutes: 55,
  /** ADR-0153: a holder whose connection dropped may come back to the same lease this long; the page stays private. */
  resumeGraceSeconds: 120,
  /** Characters of one pasted `text` input frame. */
  pasteMaxChars: 1000,
  /** Characters of the bot's sign-in reason. */
  reasonMaxChars: 200,
  /** Default `browser_session_max_days` of a sealed session (P-09). */
  sessionMaxDaysDefault: 30,
  /** Mouse-move input frames per second a client sends at most. */
  mouseMoveHz: 30,
  urlMaxChars: 2000,
  /** Characters of one `type` action. */
  typeMaxChars: 2000,
  /** ADR-0167: one publication, its text (LinkedIn's post is the longest reviewed), its files and where it goes. */
  publishMaxChars: 3000,
  publishMaxFiles: 10,
  publishPlaceMaxChars: 200,
  /** How long an approved publication covers the clicks that carry it out, in the same turn. */
  publishMinutes: 10,
} as const;

/**
 * The time budgets of one bot browser call, innermost first (CI p64/p66). Each hop waits longer than the hop it calls,
 * so the answer always comes from the layer that knows why, with its code: never "the workspace could not be reached"
 * while the page opens anyway. The API runs each call under a deadline (`apiCall`, `apiOpen`) that caps every sandboxd
 * call it makes and answers `timeout` itself, before the cell gives up (`cellCall`, `cellOpen`). A browser start the
 * open's deadline cut keeps going in sandboxd (its own `ready` gate), so the bot's next call finds the browser warm.
 * Mirrored by brw (`infra/sandbox/browser/agent.mjs` LIMITS and its launch) and the cell (`agent-channel-protocol.ts`),
 * both pinned by tests.
 */
export const BROWSER_TIMEOUTS_MS = {
  /** brw: one page load. */
  navigation: 30_000,
  /** brw: any op, its page load included; past it the op answers `timeout`. */
  agentOp: 45_000,
  /** sandboxd → brw: one op over the attached stdio (reached only by a hung agent). */
  agentLink: 50_000,
  /** brw: one Chromium launch. */
  launch: 60_000,
  /** sandboxd: how long a fresh brw has to say `ready` (the container start, the launch and its container-only retry). */
  ready: 75_000,
  /** API → sandboxd: one context op. */
  apiOp: 55_000,
  /** API: one browser call end to end; every sandboxd call runs under it. */
  apiCall: 55_000,
  /** API: one `ocw_browser_open`, a cold browser start under load included (CI p64/p66: ~22-35 s). */
  apiOpen: 75_000,
  /** Cell → API: one browser call (its deadline, then the API's transactions and answer). */
  cellCall: 65_000,
  /** Cell → API: `ocw_browser_open`. Below the 90 s an OpenClaw Codex-harness turn gives a plugin's dynamic tool. */
  cellOpen: 85_000,
} as const;

const TITLE_MAX = 200;
const SNAPSHOT_TEXT_MAX = 32_000;
/** The redacted snapshot's text bound, shared with the Work Zone browser (07.13 `WORK_BROWSER_LIMITS`). */
export const BROWSER_SNAPSHOT_TEXT_MAX = SNAPSHOT_TEXT_MAX;
const ACTIVITY_MAX = 80;
const NAME_MAX = 200;
/** A masked JPEG at 1280×800 is far below this; base64 characters. */
const IMAGE_DATA_MAX = 4_000_000;
/** Live-view coordinates are CSS pixels of the frame area. */
const COORD_MAX = 4096;
const WHEEL_DELTA_MAX = 10_000;

/** A C0/C1 control character or DEL: refused in model-written URLs and keys (the URL parser strips some silently). */
function hasControlCharacter(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/**
 * A page address a bot may open: `http:` or `https:`, parsed by WHATWG `URL`, no user info, no control characters,
 * at most 2,000 characters. Egress, the site lock and D-13 are decided by the API and the proxy, not here.
 */
export const BrowserUrl = z
  .string()
  .min(1)
  .max(BROWSER_LIMITS.urlMaxChars)
  .refine(
    (v) => {
      if (hasControlCharacter(v)) return false;
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        return false;
      }
      return (u.protocol === "http:" || u.protocol === "https:") && u.username === "" && u.password === "";
    },
    { message: "must be an http or https URL without user info" },
  );
export type BrowserUrl = z.infer<typeof BrowserUrl>;

/**
 * A host as `URL.host` reports it (lower case, punycode, `:port` when not the default, IPv6 in brackets). Never a
 * scheme, path or query: the platform keeps hosts only.
 */
export const BrowserHost = z
  .string()
  .min(1)
  .max(260)
  .regex(/^[a-z0-9.\-[\]:]+$/, { message: "must be a lower-case host" });
export type BrowserHost = z.infer<typeof BrowserHost>;

/** Why the API refused a browser tool call (the plugin turns each into a fixed sentence for the model). */
export const BrowserRefusal = z.enum([
  "no_trigger",
  "sandbox_off",
  "module_off",
  "bot_off",
  "not_allowed",
  "killed",
  "cap_reached",
  "cpu_budget",
  "budget_exhausted",
  "tainted",
  "approval_required",
  "approval_pending",
  "approval_denied",
  "approval_used",
  "too_many_pending",
  "policy_changed",
  "service_unavailable",
  "timeout",
  "not_found",
  "too_large",
  "busy",
  "paused",
  "no_context",
  "signin_not_allowed",
  "signin_pending",
  "signin_field",
  "signin_other_data",
  "signin_text",
  "signin_none",
  "signin_not_in",
  "signin_kept",
  "element_gone",
  "secret_field",
  "content_changed",
  "publish_first",
  "no_file_field",
  "navigation_refused",
  "screenshot_unavailable",
]);
export type BrowserRefusal = z.infer<typeof BrowserRefusal>;

/**
 * HTTP status per refusal: 403 decisions (incl. `no_trigger`, the Agent Channel's existing convention for a call that
 * answers no live turn), 404 what does not exist for this turn, 409 state and approvals, 413 too large, 503 the
 * browser service is down or did not answer.
 */
export const BROWSER_REFUSAL_STATUS: Readonly<Record<BrowserRefusal, 403 | 404 | 409 | 413 | 422 | 503>> = {
  no_trigger: 403,
  sandbox_off: 403,
  module_off: 403,
  bot_off: 403,
  not_allowed: 403,
  killed: 403,
  cap_reached: 403,
  cpu_budget: 403,
  budget_exhausted: 403,
  tainted: 403,
  approval_required: 409,
  approval_pending: 409,
  approval_denied: 409,
  approval_used: 409,
  too_many_pending: 409,
  policy_changed: 409,
  service_unavailable: 503,
  timeout: 503,
  not_found: 404,
  too_large: 413,
  busy: 409,
  paused: 409,
  no_context: 404,
  signin_not_allowed: 403,
  signin_pending: 409,
  signin_field: 409,
  signin_other_data: 409,
  signin_text: 409,
  signin_none: 409,
  signin_not_in: 409,
  signin_kept: 409,
  element_gone: 409,
  secret_field: 409,
  content_changed: 409,
  publish_first: 409,
  no_file_field: 409,
  navigation_refused: 403,
  screenshot_unavailable: 404,
};

// ---------------------------------------------------------------- Agent Channel bodies (`/agent-channel/v1/browser/*`)

/** The delivered turn a call answers; the human is always the stored turn's, never a field. */
const turnFields = { eventId: Id, agentId: Id };

/** An opaque node id from the agent's redacted snapshot (never a CSS, XPath or text selector). */
export const BrowserRef = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, { message: "must be a snapshot ref" });
export type BrowserRef = z.infer<typeof BrowserRef>;

/** `POST /agent-channel/v1/browser/open` (`ocw_browser_open`). */
export const AgentChannelBrowserOpen = z.strictObject({ ...turnFields, url: BrowserUrl });
export type AgentChannelBrowserOpen = z.infer<typeof AgentChannelBrowserOpen>;

export const AgentChannelBrowserOpenResponse = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  secure: z.boolean(),
  title: z.string().max(TITLE_MAX),
  /** A member's sealed session for this host is loaded (P-09). */
  signedIn: z.boolean(),
});
export type AgentChannelBrowserOpenResponse = z.infer<typeof AgentChannelBrowserOpenResponse>;

/** `POST /agent-channel/v1/browser/snapshot` (`ocw_browser_snapshot`): the redacted accessibility text. */
export const AgentChannelBrowserSnapshot = z.strictObject(turnFields);
export type AgentChannelBrowserSnapshot = z.infer<typeof AgentChannelBrowserSnapshot>;

export const AgentChannelBrowserSnapshotResponse = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  title: z.string().max(TITLE_MAX),
  /** Refs and roles with names and values; password-like values are always `[redacted]` (P-10). */
  text: z.string().max(SNAPSHOT_TEXT_MAX),
  truncated: z.boolean(),
  signedIn: z.boolean(),
});
export type AgentChannelBrowserSnapshotResponse = z.infer<typeof AgentChannelBrowserSnapshotResponse>;

export const BrowserActAction = z.enum(["click", "type", "select", "press", "scroll"]);
export type BrowserActAction = z.infer<typeof BrowserActAction>;

export const BrowserScrollDirection = z.enum(["up", "down", "left", "right"]);
export type BrowserScrollDirection = z.infer<typeof BrowserScrollDirection>;

/**
 * The fields of one browser action, shared by the bots' `ocw_browser_act` and the Work Zone's (07.13 D-07): each body
 * spreads them into its own strict object and applies `refineBrowserAct`, so both refuse the same bodies.
 */
export const BROWSER_ACT_FIELDS = {
  action: BrowserActAction,
  ref: BrowserRef.optional(),
  text: z.string().max(BROWSER_LIMITS.typeMaxChars).optional(),
  /** A key name such as `Enter`, `Tab` or `a` (no chords beyond what the agent maps). */
  key: z
    .string()
    .min(1)
    .max(32)
    .refine((k) => !hasControlCharacter(k), { message: "no control characters" })
    .optional(),
  option: z.string().min(1).max(NAME_MAX).optional(),
  direction: BrowserScrollDirection.optional(),
};

type BrowserActFields = z.infer<z.ZodObject<typeof BROWSER_ACT_FIELDS>>;

/** Each action carries what it needs (a ref to click, type or select; text; an option; a key; a direction). */
export function refineBrowserAct<T extends BrowserActFields>(v: T, ctx: z.RefinementCtx<T>): void {
  const need = (field: "ref" | "text" | "key" | "option" | "direction") => {
    if (v[field] === undefined)
      ctx.addIssue({ code: "custom", path: [field], message: `${v.action} needs ${field}` });
  };
  if (v.action === "click" || v.action === "type" || v.action === "select") need("ref");
  if (v.action === "type") need("text");
  if (v.action === "select") need("option");
  if (v.action === "press") need("key");
  if (v.action === "scroll") need("direction");
}

/**
 * ADR-0167: what a bot's browser does beside the shared actions. `publish` asks once for one publication (its exact text
 * and files); `attach` puts those files in the page.
 */
export const BotBrowserAction = z.enum([...BrowserActAction.options, "publish", "attach"]);
export type BotBrowserAction = z.infer<typeof BotBrowserAction>;

/** `POST /agent-channel/v1/browser/act` (`ocw_browser_act`): one action on a snapshot ref, or one publication. */
export const AgentChannelBrowserAct = z
  .strictObject({
    ...turnFields,
    ...BROWSER_ACT_FIELDS,
    action: BotBrowserAction,
    text: z.string().max(BROWSER_LIMITS.publishMaxChars).optional(),
    /** `publish`: attachments of the conversation, in the order they are posted. */
    files: z.array(Id).min(1).max(BROWSER_LIMITS.publishMaxFiles).optional(),
    /** `publish`: where it goes, in the bot's words ("answer to Ana's comment"). Shown, never checked. */
    place: z.string().trim().min(1).max(BROWSER_LIMITS.publishPlaceMaxChars).optional(),
  })
  .superRefine((v, ctx) => {
    const { action } = v;
    if (action === "publish") {
      if (!v.text?.trim() && !v.files)
        ctx.addIssue({ code: "custom", path: ["text"], message: "publish needs text or files" });
      if (new Set(v.files).size !== (v.files?.length ?? 0))
        ctx.addIssue({ code: "custom", path: ["files"], message: "each file once" });
    } else if (action === "attach") {
      if (v.ref === undefined) ctx.addIssue({ code: "custom", path: ["ref"], message: "attach needs ref" });
    } else refineBrowserAct({ ...v, action }, ctx as unknown as z.RefinementCtx<BrowserActFields>);
    if (action !== "publish" && (v.files !== undefined || v.place !== undefined))
      ctx.addIssue({ code: "custom", path: ["files"], message: "only publish names files or a place" });
  });
export type AgentChannelBrowserAct = z.infer<typeof AgentChannelBrowserAct>;

/** Where a download landed (P-11): the bot's workspace, or the conversation when a member session was loaded. */
export const BrowserDownload = z
  .strictObject({
    name: z.string().min(1).max(255),
    size: z.number().int().nonnegative(),
    stored: z.enum(["workspace", "conversation"]),
    /** Workspace-relative (`downloads/<name>`); never an absolute path. */
    path: RelativePath.optional(),
    attachmentId: Id.optional(),
  })
  .refine((d) => (d.stored === "workspace" ? d.path !== undefined : d.attachmentId !== undefined), {
    message: "a workspace download has a path, a conversation download an attachment",
  });
export type BrowserDownload = z.infer<typeof BrowserDownload>;

export const AgentChannelBrowserActResponse = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  signedIn: z.boolean(),
  navigated: z.boolean(),
  download: BrowserDownload.nullable(),
});
export type AgentChannelBrowserActResponse = z.infer<typeof AgentChannelBrowserActResponse>;

/** `POST /agent-channel/v1/browser/screenshot` (`ocw_browser_screenshot`, image-capable models only, D-14). */
export const AgentChannelBrowserScreenshot = z.strictObject(turnFields);
export type AgentChannelBrowserScreenshot = z.infer<typeof AgentChannelBrowserScreenshot>;

export const AgentChannelBrowserScreenshotResponse = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  image: z.strictObject({
    mimeType: z.literal("image/jpeg"),
    data: z
      .string()
      .max(IMAGE_DATA_MAX)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, { message: "must be base64" }),
    width: z.number().int().positive().max(BROWSER_LIMITS.expandedWidth),
    height: z.number().int().positive().max(BROWSER_LIMITS.expandedHeight),
    /** Fields the agent masked with drawn boxes (password-like and takeover-typed, P-10). */
    masked: z.number().int().nonnegative(),
  }),
});
export type AgentChannelBrowserScreenshotResponse = z.infer<typeof AgentChannelBrowserScreenshotResponse>;

/** `POST /agent-channel/v1/browser/wait` (`ocw_browser_wait`). */
export const BROWSER_WAIT_FIELDS = {
  for: z.enum(["load", "text", "time"]),
  text: z.string().min(1).max(NAME_MAX).optional(),
  ms: z.number().int().positive().max(30_000).optional(),
};

type BrowserWaitFields = z.infer<z.ZodObject<typeof BROWSER_WAIT_FIELDS>>;

/** A wait for text names the text; a wait for time names the milliseconds (shared with the Work Zone, 07.13 D-07). */
export function refineBrowserWait<T extends BrowserWaitFields>(v: T, ctx: z.RefinementCtx<T>): void {
  if (v.for === "text" && v.text === undefined) {
    ctx.addIssue({ code: "custom", path: ["text"], message: "wait for text needs text" });
  }
  if (v.for === "time" && v.ms === undefined) {
    ctx.addIssue({ code: "custom", path: ["ms"], message: "wait for time needs ms" });
  }
}

export const AgentChannelBrowserWait = z
  .strictObject({ ...turnFields, ...BROWSER_WAIT_FIELDS })
  .superRefine(refineBrowserWait);
export type AgentChannelBrowserWait = z.infer<typeof AgentChannelBrowserWait>;

export const AgentChannelBrowserWaitResponse = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  ok: z.boolean(),
});
export type AgentChannelBrowserWaitResponse = z.infer<typeof AgentChannelBrowserWaitResponse>;

/** What a field of a sign-in asks for. `text`: something else the site wants to sign the person in. */
export const BrowserSignInFieldKind = z.enum(["username", "password", "code", "text"]);
export type BrowserSignInFieldKind = z.infer<typeof BrowserSignInFieldKind>;

export const BROWSER_SIGNIN_ASK_LIMITS = {
  /** Of one card: a user name, a password, a code and two other questions at most. */
  fields: 4,
  options: 12,
  labelMaxChars: 80,
  messageMaxChars: 200,
} as const;

/**
 * What the bot says comes next in a sign-in (ADR-0188): `ask` a card with these fields or ways, `approve` something on
 * the person's phone, `page` the person does this step on the page itself, `in` they are in, `blocked` the site does not
 * let this browser in, `look` let me see a sign-in page that is closed to me.
 */
export const BrowserSignInNext = z.enum(["ask", "approve", "page", "in", "blocked", "look"]);
export type BrowserSignInNext = z.infer<typeof BrowserSignInNext>;

const AskedLabel = z.string().trim().min(1).max(BROWSER_SIGNIN_ASK_LIMITS.labelMaxChars);

/**
 * `POST /agent-channel/v1/browser/signin` (`ocw_browser_signin`, ADR-0188): the bot understood the page and says what it
 * asks, pointing at the elements by the refs of its last snapshot, in the person's language. The platform composes the
 * card, proves every claim it can and writes the address itself. No value ever travels here.
 */
export const AgentChannelBrowserSignIn = z
  .strictObject({
    ...turnFields,
    reason: z.string().trim().min(1).max(BROWSER_LIMITS.reasonMaxChars),
    /** Absent from a bot of an earlier version: the person does it on the page. */
    next: BrowserSignInNext.default("page"),
    fields: z
      .array(z.strictObject({ ref: BrowserRef, kind: BrowserSignInFieldKind, label: AskedLabel }))
      .max(BROWSER_SIGNIN_ASK_LIMITS.fields)
      .default([]),
    options: z
      .array(z.strictObject({ ref: BrowserRef, label: AskedLabel }))
      .max(BROWSER_SIGNIN_ASK_LIMITS.options)
      .default([]),
    /** The button that sends the fields. Without it the platform presses Enter. */
    submit: BrowserRef.optional(),
    /** The page's "keep me signed in" box: ticked when the person saves the sign-in. */
    remember: BrowserRef.optional(),
    /** Shown on the card as the bot's own words. */
    message: z.string().trim().min(1).max(BROWSER_SIGNIN_ASK_LIMITS.messageMaxChars).optional(),
    /** The site did not accept the last answer. */
    refused: z.boolean().default(false),
    /** The number to pick on the phone. */
    number: z
      .string()
      .regex(/^\d{1,3}$/)
      .optional(),
    /** What a bot of an earlier version sends. */
    manual: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (v.next === "ask" && v.fields.length + v.options.length === 0)
      issue("fields", "ask needs a field or an option");
    if (v.fields.length > 0 && v.next !== "ask") issue("fields", "only ask has fields");
    if (v.options.length > 0 && v.next !== "ask" && v.next !== "approve")
      issue("options", "only ask and approve have options");
    for (const kind of ["username", "password", "code"])
      if (v.fields.filter((f) => f.kind === kind).length > 1) issue("fields", `one ${kind} at a time`);
    if (v.fields.filter((f) => f.kind === "text").length > 2) issue("fields", "two other questions at most");
  });
export type AgentChannelBrowserSignIn = z.infer<typeof AgentChannelBrowserSignIn>;

/**
 * `posted`: the person has it on their card. `filled`: their saved sign-in went into these fields, look at the page
 * again. `signed_in`: proved. `unconfirmed`: ended as the bot said, without a proof. `blocked`: written on the card.
 * `look`: a snapshot shows the page now. Never what was asked, typed or stored.
 */
export const AgentChannelBrowserSignInResponse = z.strictObject({
  posted: z.boolean(),
  status: z.enum(["posted", "filled", "signed_in", "unconfirmed", "blocked", "look"]),
  host: BrowserHost,
});
export type AgentChannelBrowserSignInResponse = z.infer<typeof AgentChannelBrowserSignInResponse>;

/** `POST /agent-channel/v1/browser/close` (`ocw_browser_close`). */
export const AgentChannelBrowserClose = z.strictObject(turnFields);
export type AgentChannelBrowserClose = z.infer<typeof AgentChannelBrowserClose>;

export const AgentChannelBrowserCloseResponse = z.strictObject({ closed: z.literal(true) });
export type AgentChannelBrowserCloseResponse = z.infer<typeof AgentChannelBrowserCloseResponse>;

// ---------------------------------------------------------------- live view (P-08, UI-SPEC §1.4, R3)

export const BrowserContextState = z.enum([
  "connecting",
  "live",
  "idle",
  "paused",
  "private",
  "controlling",
  "reconnecting",
  "ended",
  "no_permission",
]);
export type BrowserContextState = z.infer<typeof BrowserContextState>;

/**
 * The server's `endReason` (UI-SPEC ended-reasons table). `takeover_abandoned`: a person's control ended without a hand
 * back (socket closed, idle, access lost, a dead instance's lease swept) after they sent input in it, or with a member's
 * session loaded, so the page was closed instead of going back to the bot and its watchers (ADR-0029).
 */
export const BrowserEndReason = z.enum([
  "closed_by_bot",
  "idle",
  "kill_switch",
  "module_off",
  "crashed",
  "access_lost",
  "takeover_abandoned",
]);
export type BrowserEndReason = z.infer<typeof BrowserEndReason>;

/** Why frames go to one person only: their takeover lease, or their sealed session is loaded (D-12 U-2). */
export const BrowserPrivateReason = z.enum(["takeover", "member_session"]);
export type BrowserPrivateReason = z.infer<typeof BrowserPrivateReason>;

/** Server → client control frame `state` (JSON text; frames themselves are binary JPEG). */
export const LiveStateFrame = z
  .strictObject({
    type: z.literal("state"),
    state: BrowserContextState,
    endReason: BrowserEndReason.optional(),
    pausedFor: z.enum(["approval", "signin"]).nullable(),
    /** Server-composed, masked ("clicking “Orders”"), ≤ 80 characters. */
    activity: z.string().max(ACTIVITY_MAX).nullable(),
    /** Null when the viewer may not learn the page (`no_permission`, `connecting` before the first navigation). */
    host: BrowserHost.nullable(),
    secure: z.boolean().nullable(),
    controller: z.enum(["self", "other_device", "other"]).nullable(),
    privateReason: BrowserPrivateReason.optional(),
    /**
     * ADR-0153: the page waits for this very viewer, whose controlling connection dropped: a `take` here continues that
     * control. Said only to them, only while it waits.
     */
    resumable: z.literal(true).optional(),
    /** The member whose session or lease makes the view private ("Private browsing for {member}"). */
    memberName: z.string().max(NAME_MAX).optional(),
    /** The pending approval's permalink (the `Review` link of the paused state). */
    approvalRoute: AgentCardRoute.optional(),
    /**
     * 07.8-22 (additive): the member the bot browses for, sent only with the page (states that carry the host). The web
     * words "Only {person} can take control here." and "Waiting for {person} to sign in" with it.
     */
    requesterName: z.string().max(NAME_MAX).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.state === "ended" && v.endReason === undefined) {
      ctx.addIssue({ code: "custom", path: ["endReason"], message: "an ended state names its reason" });
    }
    if (v.state === "private" && v.privateReason === undefined) {
      ctx.addIssue({ code: "custom", path: ["privateReason"], message: "a private state names its reason" });
    }
  });
export type LiveStateFrame = z.infer<typeof LiveStateFrame>;

export const LiveServerFrame = z.union([
  LiveStateFrame,
  z.strictObject({ type: z.literal("viewerCan"), watch: z.boolean(), control: z.boolean() }),
  /**
   * `expiresAt`: when control ends without input. `resume` (ADR-0153): the key that brings this holder back to the same
   * lease after a dropped connection; sent only to the holder's socket, and only when its `take` asked for one.
   */
  z.strictObject({
    type: z.literal("lease"),
    expiresAt: IsoDateTime,
    privateId: Id.optional(),
    resume: z.uuid().optional(),
  }),
  /** The focused field is password-like: the client shows the masking hint (never the value). */
  z.strictObject({ type: z.literal("focus"), sensitive: z.boolean() }),
  /**
   * 07.8-16 (additive): a `take` the server refused. `not_allowed`: the resolver's `browser.control` (only the member the
   * bot browses for); `someone_else`: another socket holds the lease; `expired`: the page ended meanwhile.
   */
  z.strictObject({
    type: z.literal("refused"),
    op: z.literal("take"),
    reason: z.enum(["not_allowed", "someone_else", "expired"]),
  }),
]);
export type LiveServerFrame = z.infer<typeof LiveServerFrame>;

const Coord = z.number().finite().min(0).max(COORD_MAX);
const WheelDelta = z.number().finite().min(-WHEEL_DELTA_MAX).max(WHEEL_DELTA_MAX);

const LiveKeyFrame = z.strictObject({
  type: z.literal("key"),
  event: z.enum(["down", "up"]),
  key: z.string().min(1).max(32),
  code: z.string().min(1).max(32),
  /** CDP bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8. */
  modifiers: z.number().int().min(0).max(15),
});
const LiveTextFrame = z.strictObject({
  type: z.literal("text"),
  text: z.string().min(1).max(BROWSER_LIMITS.pasteMaxChars),
});
const LiveMouseFrame = z.strictObject({
  type: z.literal("mouse"),
  event: z.enum(["move", "down", "up"]),
  x: Coord,
  y: Coord,
  button: z.enum(["none", "left", "middle", "right"]),
});
const LiveWheelFrame = z.strictObject({
  type: z.literal("wheel"),
  x: Coord,
  y: Coord,
  dx: WheelDelta,
  dy: WheelDelta,
});
const LiveTouchFrame = z.strictObject({
  type: z.literal("touch"),
  event: z.enum(["start", "end"]),
  x: Coord,
  y: Coord,
});

/** Input from the person in control (never logged, P-10); forwarded only while they hold the lease. */
export const LiveInputFrame = z.discriminatedUnion("type", [
  LiveKeyFrame,
  LiveTextFrame,
  LiveMouseFrame,
  LiveWheelFrame,
  LiveTouchFrame,
]);
export type LiveInputFrame = z.infer<typeof LiveInputFrame>;

const LiveResizeFrame = z
  .strictObject({
    type: z.literal("resize"),
    mode: z.enum(["small", "expanded", "phone"]),
    width: z.number().int().min(200).max(2000).optional(),
    height: z.number().int().min(200).max(2000).optional(),
  })
  .refine((v) => v.mode !== "phone" || (v.width !== undefined && v.height !== undefined), {
    message: "phone mode names the frame area",
  });

/**
 * ADR-0153. `resume` on a take: `null` asks for a key, a key comes back to the lease it names (never takes a new one).
 * Without it the lease ends with the socket, as before.
 */
export const LiveResume = z.uuid().nullable().optional();

/**
 * ADR-0153: the client got one frame. From the first one on, the server keeps at most two frames in flight to that
 * socket, so a slow link shows the newest frame instead of working through a queue of old ones.
 */
export const LiveAckFrame = z.strictObject({ type: z.literal("ack") });

/**
 * Close code of a client that gave a silent connection up (ADR-0153). The server treats it like a dropped connection;
 * 1000 is a person closing the view.
 */
export const LIVE_LOST_CLOSE = 4000;

/** The live socket of one bot page. */
export function browserLivePath(contextId: string): string {
  return `/api/v1/live/browser/${contextId}`;
}

/** Client → server JSON text frames: the lease (take, release, keep), resize (R10), acks and input. A closed union. */
export const LiveClientFrame = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("take"),
    privateVersion: z.literal(1).optional(),
    resume: LiveResume,
  }),
  LiveAckFrame,
  z.strictObject({ type: z.literal("release") }),
  z.strictObject({ type: z.literal("keep") }),
  LiveResizeFrame,
  LiveKeyFrame,
  LiveTextFrame,
  LiveMouseFrame,
  LiveWheelFrame,
  LiveTouchFrame,
]);
export type LiveClientFrame = z.infer<typeof LiveClientFrame>;

// ---------------------------------------------------------------- sign-in card, sessions, Browser tab (R1, R7)

export const BrowserSignInStatus = z.enum([
  "waiting",
  "signing_in",
  "signed_in",
  "skipped",
  "expired",
  "stopped",
]);
export type BrowserSignInStatus = z.infer<typeof BrowserSignInStatus>;

/** What a sign-in card's turn tells the bot (`cardAction.signIn`, `AgentCardActionEvent`). */
export const CardActionSignInStatus = z.enum([
  "signed_in",
  "skipped",
  "answered",
  "changed",
  "handed_back",
  "look",
]);
export type CardActionSignInStatus = z.infer<typeof CardActionSignInStatus>;

/**
 * One step of a sign-in, named by the platform from the fields the bot described (ADR-0188). `unknown`: the person does
 * it on the page. `none`: the bot is looking at the page. `captcha`: only cards from before that.
 */
export const BrowserSignInStepKind = z.enum([
  "credentials",
  "identifier",
  "password",
  "code",
  "choice",
  "approval",
  "captcha",
  "unknown",
  "none",
]);
export type BrowserSignInStepKind = z.infer<typeof BrowserSignInStepKind>;

export const BROWSER_SIGNIN_LIMITS = {
  fields: 6,
  options: 12,
  valueMaxChars: 4096,
  /** A sign-in that keeps moving is held this long after each step, never past `totalMinutes` from its start. */
  stepMinutes: 15,
  totalMinutes: 60,
  /** Answers the site may reject before the card stops asking (a real site locks the account). */
  attempts: 5,
} as const;

export const BrowserSignInFieldId = z.string().regex(/^(username|password|code|text)[2-6]?$/);
export const BrowserSignInOptionId = z.string().regex(/^o([1-9]|1[0-2])$/);

/**
 * What the card asks. `label` and `message` are the bot's words, `page` the site's own for the same element, read by the
 * platform: both untrusted plain text, for the person's card only, and shown apart. `origin` is the platform's.
 */
export const BrowserSignInStep = z.strictObject({
  kind: BrowserSignInStepKind,
  origin: z.string().max(320),
  secure: z.boolean(),
  fields: z
    .array(
      z.strictObject({
        id: BrowserSignInFieldId,
        kind: BrowserSignInFieldKind,
        label: z.string().max(80),
        page: z.string().max(80),
        /** Hidden while it is typed, and from the bot afterwards. Only a `password` is ever saved. */
        secret: z.boolean(),
      }),
    )
    .max(BROWSER_SIGNIN_LIMITS.fields),
  options: z
    .array(z.strictObject({ id: BrowserSignInOptionId, label: z.string().max(80), page: z.string().max(90) }))
    .max(BROWSER_SIGNIN_LIMITS.options),
  /** The site's words on the button the platform presses, and on the box it ticks. */
  submit: z.string().max(90).nullable(),
  remember: z.string().max(90).nullable(),
  message: z.string().max(200).nullable(),
  /** The site did not accept the last answer. */
  refused: z.boolean(),
  /** The number to pick on the phone. */
  number: z
    .string()
    .regex(/^\d{1,3}$/)
    .nullable(),
});
export type BrowserSignInStep = z.infer<typeof BrowserSignInStep>;

/**
 * A step with what only the platform keeps of the sign-in it belongs to (ADR-0188). Never sent anywhere, and never a
 * value: families of answers, the page's own words for the fields of the last one, hosts.
 */
export const StoredSignInStep = BrowserSignInStep.extend({
  /** The description in the page the fields belong to (`SandboxdContextSignIn` describe). */
  plan: z.string().optional(),
  /** One form with one button that sends it, and it is the one to press: otherwise only the person sends an answer. */
  oneForm: z.boolean().optional(),
  /** When this step began. */
  at: z.number(),
  /** The last answer, until the bot said what came of it. */
  answered: z.strictObject({ stepNo: z.number(), kind: BrowserSignInStepKind, asked: z.string() }).optional(),
  /**
   * An answer that was on the page and was not sent (`unsent`), until the site asks something again. The person may have
   * sent it themselves since, so the bot can still say that the site refused it.
   */
  held: z.strictObject({ stepNo: z.number(), kind: BrowserSignInStepKind, asked: z.string() }).optional(),
  /** What was answered already: a saved sign-in is not tried twice, nor over what the person typed. */
  given: z.array(BrowserSignInFieldKind).optional(),
  /** The site went on after a password: it took it. */
  taken: z.boolean().optional(),
  /** The person typed on the page themselves. */
  byHand: z.boolean().optional(),
  /** The host they handed the page back on: they saw it. */
  seen: z.string().optional(),
  /** The site whose saved session this page had when the sign-in began: what it gives may replace that one. */
  renews: z.string().optional(),
  /** The sign-in ended on a site nobody asked for. */
  elsewhere: z.boolean().optional(),
  /** The last answer is on the page and was not sent: the person does that in the live view. */
  unsent: z.boolean().optional(),
  /** What the page looked like when it began to wait for a phone, and how often its change woke the bot. */
  shape: z.string().nullable().optional(),
  wakes: z.number().optional(),
});
export type StoredSignInStep = z.infer<typeof StoredSignInStep>;

/** Why a sign-in ended as it did, for every reader of its card: without a proof, or refused by the site. */
export const BrowserSignInEndNote = z.enum(["unconfirmed", "blocked"]);
export type BrowserSignInEndNote = z.infer<typeof BrowserSignInEndNote>;

/**
 * `GET /api/v1/browser/sign-in-requests/:messageId`: the step the card shows, for the person it asks only (404 to
 * everyone else). Never in the card's payload, which every reader of the conversation gets.
 */
export const BrowserSignInView = z.strictObject({
  status: BrowserSignInStatus,
  stepNo: z.number().int().nonnegative(),
  /** Null: a card from before this version; the person signs in in the live view. */
  step: BrowserSignInStep.nullable(),
  /** When the step began (a bot that looks for a long time can be asked again). */
  since: IsoDateTime.nullable(),
  expiresAt: IsoDateTime,
  /** Whether what is typed is kept for next time (the person's last choice in this sign-in). */
  save: z.boolean(),
  /** An answer is being written into the page now. */
  busy: z.boolean(),
  /**
   * What happened to the last answer; the words are the client's. `changed`: the page moved and nothing was written.
   * `insecure_form`: that form would send it in the clear or to another site. `not_sent`: it is on the page and was not
   * sent, because of a robot check there or a button that is not the one of the card any more. `elsewhere`: the sign-in ended on a site
   * nobody asked for, so the person looks at it.
   */
  note: z.enum(["changed", "insecure_form", "not_sent", "unavailable", "elsewhere"]).nullable(),
  /** The person's own saved sign-ins for this exact address, by name only. */
  saved: z.array(z.strictObject({ id: Id, alias: z.string().max(80) })).max(20),
});
export type BrowserSignInView = z.infer<typeof BrowserSignInView>;

const stepNo = z.number().int().positive();
/** `POST /api/v1/browser/sign-in-requests/:messageId`: the person's answer to step `stepNo`, refused if it moved on. */
export const BrowserSignInAnswer = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("submit"),
    stepNo,
    values: z
      .partialRecord(BrowserSignInFieldId, z.string().min(1).max(BROWSER_SIGNIN_LIMITS.valueMaxChars))
      .refine((v) => Object.keys(v).length > 0),
    save: z.boolean(),
  }),
  z.strictObject({ action: z.literal("choose"), stepNo, optionId: BrowserSignInOptionId }),
  // `save`: the bot may use it by itself from now on, as the card's box says.
  z.strictObject({ action: z.literal("saved"), stepNo, profileId: Id, save: z.boolean() }),
  z.strictObject({ action: z.literal("check"), stepNo }),
]);
export type BrowserSignInAnswer = z.infer<typeof BrowserSignInAnswer>;

const Actor = z.strictObject({ id: Id, displayName: z.string().max(NAME_MAX) });

/**
 * One sealed browser session of the viewer (owner-only, P-09, D-12 U-3: member × site × bot). Never a cookie, a
 * username or any sealed value: the list proves a session exists, nothing else.
 */
export const BrowserSessionItem = z.strictObject({
  id: Id,
  /** The site it was saved for: its registrable domain, or one exact host (P-09, ADR-0152). */
  site: BrowserHost,
  agentId: Id,
  agentName: z.string().max(NAME_MAX),
  createdAt: IsoDateTime,
  lastUsedAt: IsoDateTime.nullable(),
  expiresAt: IsoDateTime,
  status: z.enum(["active", "expired"]),
});
export type BrowserSessionItem = z.infer<typeof BrowserSessionItem>;

/** `GET /api/v1/browser-sessions`. */
export const BrowserSessionList = z.strictObject({ items: z.array(BrowserSessionItem).max(500) });
export type BrowserSessionList = z.infer<typeof BrowserSessionList>;

export const BrowserConversationKind = z.enum(["channel", "thread", "dm", "group", "ai_chat"]);
export type BrowserConversationKind = z.infer<typeof BrowserConversationKind>;

/** An open context in the bot page's Browser tab ("Open now"). */
export const BrowserContextRow = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  secure: z.boolean(),
  state: BrowserContextState,
  conversation: z.strictObject({
    kind: BrowserConversationKind,
    name: z.string().max(NAME_MAX),
    route: AgentCardRoute,
  }),
  openedAt: IsoDateTime,
  viewerCan: z.strictObject({ watch: z.boolean(), control: z.boolean() }),
  /** The person the view is private for (display name), or null. */
  privateFor: z.string().max(NAME_MAX).nullable(),
  /**
   * Why the row is private (07.8-27; UI-SPEC § 3.6): `takeover` = someone is signing in ("Private sign-in in progress"),
   * `member_session` = the page carries a member's saved sign-in ("Private browsing for {member}"). Null otherwise.
   */
  privateReason: BrowserPrivateReason.nullable().optional(),
});
export type BrowserContextRow = z.infer<typeof BrowserContextRow>;

/** A host-level event ("Recent activity"): pages and addresses are never kept. */
export const BrowserActivityItem = z.strictObject({
  kind: z.enum(["opened", "signed_in", "stopped"]),
  host: BrowserHost,
  conversation: z.strictObject({ kind: BrowserConversationKind, name: z.string().max(NAME_MAX) }),
  at: IsoDateTime,
  actor: Actor.nullable(),
});
export type BrowserActivityItem = z.infer<typeof BrowserActivityItem>;

/** `GET /api/v1/agents/:id/browser`. */
export const BrowserTabView = z.strictObject({
  open: z.array(BrowserContextRow).max(50),
  activity: z.array(BrowserActivityItem).max(20),
  nextCursor: z.string().max(200).nullable(),
  runtime: z.enum(["gvisor", "hardened-runc"]).nullable(),
  /** D-14; absent when the broker did not report it. */
  browserSandbox: BrowserSandboxMode.nullable().optional(),
});
export type BrowserTabView = z.infer<typeof BrowserTabView>;

// ---------------------------------------------------------------- the conversation's open pages (07.8-26, Surface 1b)

/**
 * An open page of a conversation (or of one of its threads) the viewer may watch: what the conversation header's live
 * chip shows ("{bot} · {host}"). The host only, never a path; the resolver's `browser.watch` decided each row.
 */
export const ConversationBrowserItem = z.strictObject({
  contextId: Id,
  host: BrowserHost,
  secure: z.boolean(),
  bot: z.strictObject({
    id: Id,
    displayName: z.string().max(NAME_MAX),
    avatarUrl: z.string().max(2048).nullable(),
  }),
  /** The thread the page was opened in (its root message), or null for the conversation itself. */
  threadRootId: Id.nullable(),
});
export type ConversationBrowserItem = z.infer<typeof ConversationBrowserItem>;

/** `GET /api/v1/conversations/:id/browsers`. */
export const ConversationBrowserList = z.strictObject({ items: z.array(ConversationBrowserItem).max(50) });
export type ConversationBrowserList = z.infer<typeof ConversationBrowserList>;
