"use client";

import {
  type CreateSkillRequest,
  type SkillFinding,
  STORE_SKILL_LIMITS,
  StoreSkillName,
  SYSTEM_SKILLS,
  skillTextBytes,
} from "@ocw/contracts";
import { ChevronDown, ChevronLeft, Info, Puzzle, TriangleAlert } from "lucide-react";
import { useId, useReducer, useRef, useState } from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { DiscardQuestion } from "@/components/editor/text-file-editor";
import { Markdown } from "@/components/markdown/markdown";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { OFFLINE_SENTENCE, refusalText } from "@/lib/skills-model";
import { DEFAULT_TEXT_WORDS, type TextEditorWords } from "@/lib/text-file-adapter";
import { cn } from "@/lib/utils";
import { BlockedFindings, TOUCH, WARNING_TONES } from "./save-version-dialog";

/**
 * 07.27 (D-12, D-13; UI-SPEC § 3; S3): New skill (`/skills/new`). A form in the import page's centred column: Title
 * (≤ 80), Name (kebab case from the title until the person edits it, mono, the store's name rule), Description
 * (≤ 1024, a counter from 900), Instructions (Write / Preview through the document Markdown), More options (allowed
 * tools, license) and the S3 sentence, with a sticky footer. From an agent's draft (`?draft=`) every field is prefilled,
 * the strip names the agent and the chat and, when the draft read outside content, the outside-content line shows;
 * Create skill then decides the card. Client checks mirror the server's; the server decides again and its refusal comes
 * back in `refusal`. Leaving with changes asks first (the 07.25 `DiscardQuestion`). Nothing here calls the API.
 *
 * A finding in `SKILL.md` reads "Instructions, line {n}": the container passes findings with lines counted in the
 * instructions the person typed (it subtracts the frontmatter lines the server put in front).
 */

export const TITLE_MAX = 80;
export const DESCRIPTION_MAX = STORE_SKILL_LIMITS.descriptionMax;
/** The description counter shows from here (§ 3). */
export const DESCRIPTION_COUNTER_FROM = 900;
/** The instructions counter shows from 36 KB; 40 KB is the scanner's `skill_md_large` warning size. */
export const BODY_COUNTER_FROM = 36 * 1024;
export const BODY_WARN_BYTES = STORE_SKILL_LIMITS.skillMdWarnBytes;
export const LICENSE_MAX = 64;
const RESERVED: ReadonlySet<string> = new Set(Object.values(SYSTEM_SKILLS));

/** "Supplier e-mails ¡Ya!" → "supplier-e-mails-ya": accents folded, anything else a single dash, ≤ 64 characters. */
export function kebabName(title: string): string {
  return title
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

export interface NewSkillState {
  title: string;
  name: string;
  /** The person typed a name (or the draft named it): the title no longer moves it. */
  nameEdited: boolean;
  /** The draft named the skill: the Name is read-only. */
  nameLocked: boolean;
  description: string;
  body: string;
  mode: "write" | "preview";
  moreOpen: boolean;
  allowedTools: string;
  license: string;
  /** Something was typed since the form opened. */
  dirty: boolean;
  /** Create was pressed once: required fields show their errors. */
  submitted: boolean;
}

export type NewSkillAction =
  | { type: "title"; value: string }
  | { type: "name"; value: string }
  | { type: "description"; value: string }
  | { type: "body"; value: string }
  | { type: "mode"; mode: "write" | "preview" }
  | { type: "more"; open: boolean }
  | { type: "allowedTools"; value: string }
  | { type: "license"; value: string }
  | { type: "submit" };

export interface NewSkillPrefill {
  draftId: string;
  name?: string;
  title: string;
  description: string;
  body: string;
  allowedTools?: string;
  license?: string;
  /** The draft was written after reading outside content (D-12, D-33). */
  tainted: boolean;
  /** The drafting agent and its chat, as the draft's view names them (null: not named, never invented). */
  agentName: string | null;
  chatTitle: string | null;
}

/** UI-SPEC § 3: "From {Agent}'s draft in «{chat}»." (shorter when the view names no chat or agent). */
function draftStrip(p: Pick<NewSkillPrefill, "agentName" | "chatTitle">): string {
  if (p.agentName === null) return "From your agent's draft.";
  return p.chatTitle === null
    ? `From ${p.agentName}'s draft.`
    : `From ${p.agentName}'s draft in «${p.chatTitle}».`;
}

/** The form's first state: empty, or the draft's fields (a named draft locks the Name). */
export function initNewSkill(prefill?: NewSkillPrefill): NewSkillState {
  const named = !!prefill?.name;
  return {
    title: prefill?.title ?? "",
    name: prefill?.name ?? kebabName(prefill?.title ?? ""),
    nameEdited: named,
    nameLocked: named,
    description: prefill?.description ?? "",
    body: prefill?.body ?? "",
    mode: "write",
    moreOpen: !!(prefill?.allowedTools || prefill?.license),
    allowedTools: prefill?.allowedTools ?? "",
    license: prefill?.license ?? "",
    dirty: false,
    submitted: false,
  };
}

export function newSkillReducer(state: NewSkillState, action: NewSkillAction): NewSkillState {
  switch (action.type) {
    case "title":
      return {
        ...state,
        title: action.value,
        name: state.nameEdited ? state.name : kebabName(action.value),
        dirty: true,
      };
    case "name":
      return state.nameLocked ? state : { ...state, name: action.value, nameEdited: true, dirty: true };
    case "description":
      return { ...state, description: action.value, dirty: true };
    case "body":
      return { ...state, body: action.value, dirty: true };
    case "mode":
      return { ...state, mode: action.mode };
    case "more":
      return { ...state, moreOpen: action.open };
    case "allowedTools":
      return { ...state, allowedTools: action.value, dirty: true };
    case "license":
      return { ...state, license: action.value, dirty: true };
    case "submit":
      return { ...state, submitted: true };
  }
}

/** The Name's own error, shown as soon as it is typed or derived (§ 3). */
export function nameError(name: string): string | null {
  if (name === "") return null;
  if (!StoreSkillName.safeParse(name).success) return "Use lowercase letters, numbers and dashes.";
  if (RESERVED.has(name)) return `“${name}” is reserved for a built-in skill.`;
  return null;
}

/** Every client check (§ 3): required fields only after a try; the name always. */
export function newSkillErrors(state: NewSkillState): {
  title?: string;
  name?: string;
  description?: string;
  body?: string;
} {
  const out: { title?: string; name?: string; description?: string; body?: string } = {};
  if (state.title.trim() === "") out.title = "Give the skill a title.";
  const name =
    nameError(state.name) ?? (state.name === "" ? "Use lowercase letters, numbers and dashes." : null);
  if (name) out.name = name;
  if (state.description.trim() === "") out.description = "Describe what it does and when to use it.";
  if (skillTextBytes(state.body) > STORE_SKILL_LIMITS.textBytes)
    out.body = "Files in a skill can be up to 256 KB.";
  return out;
}

/** The request Create skill sends, or null while a client check fails. */
export function createRequestOf(state: NewSkillState, draftId?: string): CreateSkillRequest | null {
  const errors = newSkillErrors(state);
  if (Object.keys(errors).length > 0) return null;
  const allowedTools = state.allowedTools.trim().replace(/\s+/g, " ");
  const license = state.license.trim();
  return {
    title: state.title.trim(),
    name: state.name,
    description: state.description.trim(),
    body: state.body,
    ...(allowedTools ? { allowedTools } : {}),
    ...(license ? { license } : {}),
    ...(draftId ? { draftId } : {}),
  };
}

const DISCARD_WORDS: TextEditorWords = {
  ...DEFAULT_TEXT_WORDS,
  discardTitle: () => "Discard this new skill?",
  discardBody: "What you wrote hasn't been saved.",
  keepEditing: "Keep editing",
  discard: "Discard",
};

const CREATE_FAILED = "Couldn't create the skill. Try again.";

/** The refusal's words and where they show: under the Name, as the findings strip, or under the form. */
function refusalOf(
  refusal: NewSkillPageProps["refusal"],
  name: string,
): { name?: string; findings?: readonly SkillFinding[]; form?: string } {
  if (!refusal) return {};
  switch (refusal.code) {
    case "skill_name_taken":
    case "skill_name_reserved":
      return { name: refusalText(refusal.code, { name }) };
    case "skill_blocked":
      return refusal.findings && refusal.findings.length > 0
        ? { findings: refusal.findings }
        : { form: refusalText(refusal.code) };
    case "skill_cap_reached":
    case "skill_invalid":
      return { form: refusalText(refusal.code) };
    case "offline":
      return { form: OFFLINE_SENTENCE };
    default:
      return { form: CREATE_FAILED };
  }
}

export interface NewSkillPageProps {
  prefill?: NewSkillPrefill;
  /** The person may create skills (`skill.create`). */
  canCreate: boolean;
  pending: boolean;
  /** The server's refusal (`skill_blocked` with findings, `skill_name_taken`, `skill_cap_reached`, "offline", …). */
  refusal?: { code: string; findings?: readonly SkillFinding[] } | null;
  /** Tests start from a given state. */
  initialState?: NewSkillState;
  onCreate: (request: CreateSkillRequest) => void;
  onCancel: () => void;
  onImport: () => void;
}

export function NewSkillPage({
  prefill,
  canCreate,
  pending,
  refusal,
  initialState,
  onCreate,
  onCancel,
  onImport,
}: NewSkillPageProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const ids = {
    title: `skill-new-title-${uid}`,
    name: `skill-new-name-${uid}`,
    description: `skill-new-description-${uid}`,
    body: `skill-new-body-${uid}`,
    more: `skill-new-more-${uid}`,
    tools: `skill-new-tools-${uid}`,
    license: `skill-new-license-${uid}`,
    denied: `skill-new-denied-${uid}`,
  };
  const [state, dispatch] = useReducer(newSkillReducer, initialState ?? initNewSkill(prefill));
  const [leaving, setLeaving] = useState<null | (() => void)>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  const errors = newSkillErrors(state);
  const server = refusalOf(refusal, state.name);
  const show = (key: keyof typeof errors) => (state.submitted ? errors[key] : undefined);
  const titleError = show("title");
  const nameShown = server.name ?? nameError(state.name) ?? show("name") ?? undefined;
  const descriptionError = show("description");
  const bodyError = errors.body;
  const descriptionLength = state.description.length;
  const bodyBytes = skillTextBytes(state.body);
  const nameHint =
    state.name === ""
      ? "Lowercase letters, numbers and dashes."
      : `Used to call it: /${state.name}. Lowercase letters, numbers and dashes.`;
  const blocked = !canCreate || pending;

  const leave = (go: () => void) => (state.dirty ? setLeaving(() => go) : go());
  const create = () => {
    if (blocked) return;
    dispatch({ type: "submit" });
    const request = createRequestOf(state, prefill?.draftId);
    if (request) onCreate(request);
    else titleRef.current?.focus();
  };

  return (
    <form
      data-testid="skill-new"
      aria-labelledby={`${uid}-heading`}
      noValidate
      className="mx-auto grid w-full max-w-3xl gap-6 px-4 pt-6 sm:px-6"
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(TOUCH, "-ml-2 text-muted-foreground")}
          onClick={() => leave(onCancel)}
        >
          <ChevronLeft aria-hidden />
          Skills
        </Button>
        <span aria-hidden className="text-muted-foreground">
          <Puzzle className="size-[18px]" />
        </span>
        <h1 id={`${uid}-heading`} className="font-semibold text-[15px] tracking-tight">
          New skill
        </h1>
      </div>

      {prefill ? (
        <div className="grid gap-2">
          <p className="rounded-lg border bg-muted/40 px-3 py-2 text-[13px]">{draftStrip(prefill)}</p>
          {prefill.tainted ? (
            <p
              role="note"
              className={cn("flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]", WARNING_TONES)}
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{`${prefill.agentName ?? "Your agent"} wrote this after reading outside content. Check every line before you save.`}</span>
            </p>
          ) : null}
        </div>
      ) : null}

      <FormField id={ids.title} label="Title" error={titleError}>
        <Input
          ref={titleRef}
          id={ids.title}
          data-testid="skill-new-title"
          value={state.title}
          maxLength={TITLE_MAX}
          required
          autoComplete="off"
          aria-invalid={!!titleError}
          aria-describedby={describedBy(ids.title, titleError)}
          className={cn(TOUCH, "max-lg:text-base")}
          onChange={(e) => dispatch({ type: "title", value: e.currentTarget.value })}
        />
      </FormField>

      <FormField id={ids.name} label="Name" hint={nameHint} error={nameShown}>
        <Input
          id={ids.name}
          data-testid="skill-new-name"
          value={state.name}
          maxLength={64}
          readOnly={state.nameLocked}
          pattern="^[a-z0-9][a-z0-9\-]{0,63}$"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={!!nameShown}
          aria-describedby={describedBy(ids.name, nameShown, nameHint)}
          className={cn(TOUCH, "font-mono max-lg:text-base sm:max-w-sm")}
          onChange={(e) => dispatch({ type: "name", value: e.currentTarget.value })}
        />
      </FormField>

      <FormField
        id={ids.description}
        label="Description"
        hint="Agents read this to decide when to use it. Say what it does and when."
        error={descriptionError}
        action={
          descriptionLength >= DESCRIPTION_COUNTER_FROM ? (
            <span className="text-muted-foreground text-xs tabular-nums" aria-live="polite">
              {`${descriptionLength}/${DESCRIPTION_MAX}`}
            </span>
          ) : null
        }
      >
        <Textarea
          id={ids.description}
          data-testid="skill-new-description"
          value={state.description}
          rows={3}
          maxLength={DESCRIPTION_MAX}
          required
          aria-invalid={!!descriptionError}
          aria-describedby={describedBy(ids.description, descriptionError, "hint")}
          className="min-h-0 max-lg:text-base"
          onChange={(e) => dispatch({ type: "description", value: e.currentTarget.value })}
        />
      </FormField>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span id={`${ids.body}-label`} className="font-medium text-sm">
            Instructions
          </span>
          {bodyBytes >= BODY_COUNTER_FROM ? (
            <span
              className={cn(
                "text-xs tabular-nums",
                bodyBytes > BODY_WARN_BYTES ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground",
              )}
            >
              {`${formatBytes(bodyBytes)} / 40 KB`}
            </span>
          ) : null}
        </div>
        <Tabs
          value={state.mode}
          onValueChange={(v) => dispatch({ type: "mode", mode: v === "preview" ? "preview" : "write" })}
          data-testid="skill-new-body-mode"
          className="gap-2"
        >
          <TabsList aria-labelledby={`${ids.body}-label`}>
            <TabsTrigger value="write">Write</TabsTrigger>
            <TabsTrigger value="preview">Preview</TabsTrigger>
          </TabsList>
          <TabsContent value="write">
            <Textarea
              id={ids.body}
              data-testid="skill-new-body"
              value={state.body}
              aria-label="Instructions, Markdown"
              aria-invalid={!!bodyError}
              aria-describedby={bodyError ? `${ids.body}-error` : undefined}
              className="field-sizing-content min-h-64 font-sans text-sm leading-[22px] max-lg:text-base"
              onChange={(e) => dispatch({ type: "body", value: e.currentTarget.value })}
            />
          </TabsContent>
          <TabsContent value="preview" className="min-h-64 rounded-md border px-4 py-3">
            {state.body.trim() === "" ? (
              <p className="text-[13px] text-muted-foreground">This skill has no instructions yet.</p>
            ) : (
              <Markdown variant="document" text={state.body} />
            )}
          </TabsContent>
        </Tabs>
        {bodyError ? (
          <p id={`${ids.body}-error`} role="alert" className="text-[13px] text-destructive">
            {bodyError}
          </p>
        ) : null}
      </div>

      <div className="grid gap-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="skill-new-more"
          aria-expanded={state.moreOpen}
          aria-controls={ids.more}
          className={cn(TOUCH, "-ml-2 w-fit text-muted-foreground")}
          onClick={() => dispatch({ type: "more", open: !state.moreOpen })}
        >
          <ChevronDown aria-hidden className={cn("transition-transform", !state.moreOpen && "-rotate-90")} />
          More options (allowed tools, license)
        </Button>
        {state.moreOpen ? (
          <div id={ids.more} className="grid gap-4 sm:grid-cols-[1fr_12rem]">
            <FormField
              id={ids.tools}
              label="Allowed tools"
              hint="Only these tools can run when the skill is used. Leave empty to keep the chat's tools."
            >
              <Input
                id={ids.tools}
                data-testid="skill-new-allowed-tools"
                value={state.allowedTools}
                maxLength={1024}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={describedBy(ids.tools, undefined, "hint")}
                className={cn(TOUCH, "font-mono max-lg:text-base")}
                onChange={(e) => dispatch({ type: "allowedTools", value: e.currentTarget.value })}
              />
            </FormField>
            <FormField id={ids.license} label="License">
              <Input
                id={ids.license}
                data-testid="skill-new-license"
                value={state.license}
                maxLength={LICENSE_MAX}
                autoComplete="off"
                className={cn(TOUCH, "max-lg:text-base")}
                onChange={(e) => dispatch({ type: "license", value: e.currentTarget.value })}
              />
            </FormField>
          </div>
        ) : null}
      </div>

      <div>
        <Button
          type="button"
          variant="link"
          data-testid="skill-new-import"
          className="relative h-auto p-0 text-[13px] text-primary-text after:absolute after:-inset-3 lg:after:hidden"
          onClick={() => leave(onImport)}
        >
          Have a folder already? Import a ZIP
        </Button>
      </div>

      {server.findings ? <BlockedFindings findings={server.findings} skillMdLabel="Instructions" /> : null}
      {server.form ? (
        <p role="alert" className="text-[13px] text-destructive">
          {server.form}
        </p>
      ) : null}

      <div className="sticky bottom-0 -mx-4 grid gap-2 border-t bg-background/95 px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+12px)] backdrop-blur sm:-mx-6 sm:px-6 sm:pb-3">
        <p className="text-muted-foreground text-xs">
          Only you can use it until you share it. Your agents can use it as soon as you create it.
        </p>
        {canCreate ? null : (
          <p id={ids.denied} className="flex items-start gap-1.5 text-[13px]">
            <Info aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            Your organization doesn't let you create skills. You can still install the ones shared with you.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            data-testid="skill-new-cancel"
            className={cn(TOUCH, "max-sm:flex-1")}
            onClick={() => leave(onCancel)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            data-testid="skill-new-create"
            disabled={blocked}
            aria-describedby={canCreate ? undefined : ids.denied}
            className={cn(TOUCH, "max-sm:flex-1")}
            onClick={create}
          >
            {pending ? <Spinner /> : null}
            {pending ? "Creating…" : "Create skill"}
          </Button>
        </div>
      </div>

      <DiscardQuestion
        open={leaving !== null}
        name={state.title}
        words={DISCARD_WORDS}
        testId="skill-new-discard"
        onKeep={() => setLeaving(null)}
        onDiscard={() => {
          const go = leaving;
          setLeaving(null);
          go?.();
        }}
      />
    </form>
  );
}
