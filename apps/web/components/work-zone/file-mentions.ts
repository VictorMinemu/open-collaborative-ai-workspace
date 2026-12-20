"use client";

import {
  canonicalFileName,
  SESSION_FILE_LOOKUP_LIMITS,
  slashDisposition,
  WORK_PROMPT_MAX_HOST_FILE_REFS,
  WorkPromptFileSelection,
  type WorkSession,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { watchSessionFileProof } from "@/lib/use-live-session";
import { useWorkSessionFiles } from "@/lib/work-session-files";
import {
  promptFileCheckout,
  useWorkSession,
  useWorkSessionScope,
  type WorkSessionScope,
  wzKeys,
} from "@/lib/workzone-queries";
import { hostAvailable } from "./meta";

type Choice = WorkSessionFileLookupResult["files"][number];
type Token = { start: number; end: number; prefix: string };
const limit = SESSION_FILE_LOOKUP_LIMITS.maxPrefixChars;
const empty: readonly Choice[] = [];
const stale = "This file is no longer available. Choose it again before sending.";

/** Keep settings commands separate from prompt permission. File and
 * dictation gestures need a connected, currently writable session. */
export function composerActions(input: {
  session: Pick<WorkSession, "runtime" | "deviceOnline" | "status" | "offlineSince">;
  text: string;
  current: boolean;
  leftProject: boolean;
  waiting: boolean;
  folder: boolean;
  folderActive?: boolean;
  canPrompt: boolean;
  canConfigure: boolean;
  canUpload: boolean;
  canQueue: boolean;
  canReplace: boolean;
  canSteer: boolean;
}) {
  const { session } = input;
  const allowed =
    input.current &&
    !input.leftProject &&
    session.status !== "archived" &&
    (!input.folder || input.folderActive === true);
  const online = hostAvailable(session);
  const prompt = allowed && input.canPrompt;
  const configure = allowed && online && input.canConfigure;
  const slash = input.text.trimStart().startsWith("/");
  const command = slash ? slashDisposition(input.text.trimStart(), session.runtime) : null;
  const control = prompt && online && !slash;
  const send =
    command?.kind === "settings"
      ? configure
      : prompt && (!slash || online) && (command?.kind === "refused" || !input.waiting || input.canQueue);
  return {
    editable: prompt || configure,
    send,
    configure,
    dictate: prompt && online,
    attach: prompt && online && !input.folder && input.canUpload,
    mention: control && !input.folder,
    steer: control && input.canSteer,
    replace: control && input.canQueue && input.canReplace,
  };
}

type SuggestionKey = { kind: "move" | "select"; index: number } | { kind: "dismiss" | "leave" };
export function suggestionKey(
  event: KeyboardEvent,
  count: number,
  active: number,
): SuggestionKey | undefined {
  if (!count || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.key === "Tab") return { kind: "leave" };
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key === "Escape") return { kind: "dismiss" };
  if (event.key === "Enter" && !event.repeat) return { kind: "select", index: active };
  if (event.key === "ArrowUp" || event.key === "ArrowDown")
    return { kind: "move", index: (active + (event.key === "ArrowUp" ? -1 : 1) + count) % count };
}

/** A token is an editing range, never permission to attach anything. */
export function fileMentionAt(text: string, start: number, end: number): Token | undefined {
  if (
    start !== end ||
    start < 1 ||
    end > text.length ||
    text.trimStart().startsWith("/") ||
    (text[end] && !/\s/u.test(text[end]))
  )
    return;
  const from = Math.max(0, end - limit - 1);
  const at = text.lastIndexOf("@", end - 1);
  if (at < from || (at > 0 && !/\s/u.test(text[at - 1]!))) return;
  const prefix = text.slice(at + 1, end);
  if (
    !prefix ||
    /[\s@\\:\p{Cc}]/u.test(prefix) ||
    prefix.startsWith("/") ||
    prefix.split("/").some((s) => s === "." || s === "..")
  )
    return;
  return { start: at, end, prefix };
}

export function insertFileMention(text: string, token: Token) {
  if (text.slice(token.start, token.end) !== `@${token.prefix}`) return;
  return { text: text.slice(0, token.start) + text.slice(token.end), caret: token.start };
}

/** Recheck each immutable selection at the last gesture. Only opaque handles
 * in the original order go to the API, which rechecks authorization again. */
export async function validateFileMentions(
  id: string,
  checkoutGeneration: string,
  files: readonly Choice[],
  signal: AbortSignal,
) {
  const selection = WorkPromptFileSelection.parse({
    checkoutGeneration,
    handles: files.map((f) => f.handle),
  });
  if (
    new Set(files.map((f) => canonicalFileName(f.path))).size !== files.length ||
    files.some((f) => Date.parse(f.expiresAt) <= Date.now())
  )
    throw Error(stale);
  for (const file of files) {
    signal.throwIfAborted();
    const body = WorkSessionFileLookupRequest.parse({
      kind: "validate",
      checkoutGeneration,
      handle: file.handle,
    });
    const result = await api.post<unknown>(`/api/v1/work-sessions/${id}/files/lookup`, { body, signal });
    signal.throwIfAborted();
    const checked = WorkSessionFileLookupResult.safeParse(result).data;
    const exact = checked?.files[0];
    if (
      !checked ||
      checked.truncated ||
      checked.files.length !== 1 ||
      !exact ||
      exact.handle !== file.handle ||
      exact.path !== file.path ||
      exact.expiresAt !== file.expiresAt ||
      Date.parse(exact.expiresAt) <= Date.now()
    )
      throw Error(stale);
  }
  return selection;
}

/** Keep selected handles out of the text, the query cache and browser storage.
 * A scope retirement also cancels the last preflight before a send. */
export function createFileMentionDraft(qc: QueryClient, scope: WorkSessionScope, generation: string) {
  let files = empty;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let open = false;
  const listeners = new Set<() => void>();
  const current = () => open && scope.current() && !!generation && !scope.signal.aborted;
  function replace(next: readonly Choice[]) {
    clearTimeout(timer);
    controller?.abort();
    controller = undefined;
    files = next;
    if (files.length)
      timer = setTimeout(
        forget,
        Math.min(
          SESSION_FILE_LOOKUP_LIMITS.selectionMs,
          ...files.map((f) => Date.parse(f.expiresAt) - Date.now()),
        ),
      );
    for (const notify of listeners) notify();
  }
  function forget() {
    const selected = !!files.length;
    replace(empty);
    if (selected) toast.warning(stale);
  }
  return {
    mount() {
      if (!generation || !scope.current()) return;
      open = true;
      const retire = () => {
        open = false;
        forget();
      };
      const stop = watchSessionFileProof(qc, scope, generation, true, retire);
      scope.signal.addEventListener("abort", retire, { once: true });
      return () => {
        open = false;
        scope.signal.removeEventListener("abort", retire);
        stop?.();
        replace(empty);
      };
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    read: () => (current() ? files : empty),
    add(choice: Choice) {
      if (!current() || Date.parse(choice.expiresAt) <= Date.now()) return false;
      if (files.some((file) => canonicalFileName(file.path) === canonicalFileName(choice.path))) {
        toast.info("This file is already selected.");
        return false;
      }
      if (files.length >= WORK_PROMPT_MAX_HOST_FILE_REFS) {
        toast.info(`Choose up to ${WORK_PROMPT_MAX_HOST_FILE_REFS} files per prompt.`);
        return false;
      }
      replace([...files, choice]);
      return true;
    },
    clear: () => replace(empty),
    remove: (handle: string) => replace(files.filter((file) => file.handle !== handle)),
    async validate(selected: readonly Choice[]) {
      if (!current() || !files.length || files !== selected) throw Error(stale);
      const pending = new AbortController();
      controller = pending;
      try {
        const proof = await validateFileMentions(
          scope.id,
          generation,
          selected,
          AbortSignal.any([scope.signal, pending.signal]),
        );
        if (!current() || files !== selected || pending.signal.aborted) throw Error(stale);
        return proof;
      } catch {
        if (selected === files) replace(empty);
        throw Error(stale);
      } finally {
        if (controller === pending) controller = undefined;
      }
    },
  };
}

export function useFileMentions(
  session: WorkSession,
  canPrompt: boolean,
  textarea: RefObject<HTMLTextAreaElement | null>,
  setText: (value: string) => void,
  exclude: () => void,
) {
  const qc = useQueryClient();
  const scope = useWorkSessionScope(session.id);
  const detail = useWorkSession(session.id, { enabled: false }).data;
  const current = () => {
    const read = qc.getQueryData<typeof detail>(wzKeys.session(session.id));
    return (
      !!scope.viewer &&
      scope.current() &&
      read?.session.id === session.id &&
      !read.rightsPending &&
      read.viewerState !== "left_project"
    );
  };
  const generation = canPrompt && current() ? (promptFileCheckout(detail, session) ?? "") : "";
  const draft = useMemo(() => createFileMentionDraft(qc, scope, generation), [qc, scope, generation]);

  const files = useSyncExternalStore(draft.subscribe, draft.read, () => empty);
  const { state, change, clear, select } = useWorkSessionFiles(scope, generation, true);
  const listId = useId();
  const token = useRef<Token | undefined>(undefined);
  const restore = useRef<number | undefined>(undefined);
  const [active, setActive] = useState(0);
  const options = state.status === "ready" ? state.files : empty;
  const optionId = (i: number) => `${listId}-${i}`;
  const dismiss = () => {
    token.current = undefined;
    clear();
  };
  function search(el: HTMLTextAreaElement) {
    const next =
      generation && current() && el === document.activeElement
        ? fileMentionAt(el.value, el.selectionStart, el.selectionEnd)
        : undefined;
    if (!next) return dismiss();
    if (token.current?.start === next.start && token.current.prefix === next.prefix) return;
    token.current = next;
    setActive(0);
    change(next.prefix);
  }
  useLayoutEffect(() => {
    const close = draft.mount();
    return () => {
      token.current = undefined;
      restore.current = undefined;
      close?.();
    };
  }, [draft]);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    if (restore.current !== undefined) {
      const caret = restore.current;
      restore.current = undefined;
      el.setSelectionRange(caret, caret);
    }
    if (state.status !== "selected") return;
    const range = token.current;
    token.current = undefined;
    clear();
    if (
      !range ||
      el !== document.activeElement ||
      el.selectionStart !== range.end ||
      el.selectionEnd !== range.end
    )
      return;
    const next = insertFileMention(el.value, range);
    if (!next || !draft.add(state.file)) return;
    restore.current = next.caret;
    exclude();
    setText(next.text);
  });
  const highlighted = options[active] ? optionId(active) : undefined;
  useLayoutEffect(() => {
    if (highlighted) document.getElementById(highlighted)?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);
  const status =
    state.status === "ready"
      ? `${state.files.length} ${state.files.length === 1 ? "file" : "files"}${state.truncated ? ". Refine your search." : ""}`
      : state.status === "empty"
        ? "No matching files."
        : state.status === "loading"
          ? "Finding files…"
          : state.status === "checking"
            ? "Checking file…"
            : state.status === "expired"
              ? "Search again to select a file."
              : state.status === "invalid"
                ? "Enter a relative path."
                : state.status === "refused" || state.status === "offline" || state.status === "unavailable"
                  ? "File lookup is unavailable."
                  : "";
  return {
    files,
    options,
    listId,
    optionId,
    active,
    setActive,
    search,
    dismiss,
    select,
    status,
    draft,
    current,
    leftProject: detail?.viewerState === "left_project",
    checking: state.status === "checking",
    busy: state.status === "checking" || state.status === "loading",
    submit: () => draft.validate(files),
  };
}
