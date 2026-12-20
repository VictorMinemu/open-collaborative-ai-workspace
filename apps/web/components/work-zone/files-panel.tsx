"use client";

import { SESSION_FILE_LOOKUP_LIMITS } from "@ocw/contracts";
import { File, Search } from "lucide-react";
import { useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useSessionArtifacts } from "@/lib/session-artifacts";
import { type FileLookupState, useWorkSessionFiles } from "@/lib/work-session-files";
import type { WorkSessionScope } from "@/lib/workzone-queries";

import { ArtifactList } from "./artifact-list";
import { ArtifactShare, type ShareOptions } from "./artifact-share";
import { type EditorScope, OpenInEditor } from "./open-in-editor";

interface FilesProps {
  editor?: EditorScope;
  sharing?: ShareOptions;
  state: FileLookupState;
  canMention: boolean;
  change: (prefix: string) => void;
  select: (handle: string) => void;
  clear: () => void;
  retry: () => void;
}

function statusText(state: FileLookupState) {
  switch (state.status) {
    case "idle":
      return "Start typing a relative path in this checkout.";
    case "loading":
      return "Searching this checkout…";
    case "checking":
      return "Checking this file…";
    case "empty":
      return "No matching files.";
    case "expired":
      return "The file selection expired. Search again.";
    case "invalid":
      return "Enter a relative path in this checkout.";
    case "refused":
      return "Access denied. Check your session permissions.";
    case "offline":
      return "You’re offline. Reconnect to search files.";
    case "unavailable":
      return "File lookup is unavailable. Check that the host supports search and the file still exists.";
    case "selected":
      return "Selected file";
    case "ready":
      return `${state.files.length} ${state.files.length === 1 ? "file" : "files"}${state.truncated ? " shown. Refine your search." : ""}`;
  }
}

export function FilesView({ state, canMention, change, select, clear, retry, editor, sharing }: FilesProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  function act(action: () => void) {
    input.current?.focus({ preventScroll: true });
    action();
  }
  return (
    <section
      aria-label="Checkout files"
      data-testid="files-panel"
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 text-sm [overflow-wrap:anywhere]"
    >
      <label htmlFor={id} className="font-medium">
        Search files
      </label>
      <div className="relative min-w-0">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <input
          id={id}
          ref={input}
          type="search"
          autoComplete="off"
          spellCheck={false}
          maxLength={SESSION_FILE_LOOKUP_LIMITS.maxPrefixChars}
          className="min-h-[44px] w-full min-w-0 rounded-lg border bg-background py-2 pr-2 pl-10 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          value={state.prefix}
          onChange={(event) => change(event.currentTarget.value)}
        />
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        {statusText(state)}
      </p>
      {state.status === "ready" && state.files.length > 0 ? (
        <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
          {state.files.map((file) => (
            <li key={file.handle} className="min-w-0">
              <button
                type="button"
                className="flex min-h-[44px] w-full min-w-0 items-start gap-2 rounded-lg p-2.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => act(() => select(file.handle))}
              >
                <File aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <bdi className="min-w-0 font-mono text-sm">{file.path}</bdi>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {state.status === "selected" ? (
        <div className="grid min-w-0 gap-3 rounded-lg border p-3">
          <bdi className="min-w-0 font-mono text-sm">{state.file.path}</bdi>
          {editor ? <OpenInEditor key={state.file.handle} {...editor} file={state.file} /> : null}
          {editor && sharing ? (
            <ArtifactShare
              key={state.file.handle}
              {...editor}
              file={state.file}
              options={sharing}
              clear={() => act(clear)}
            />
          ) : null}
          {canMention ? (
            <p className="text-sm text-muted-foreground">Available for a prompt reference.</p>
          ) : null}
          <Button
            variant="outline"
            className="min-h-[44px] h-auto whitespace-normal"
            onClick={() => act(clear)}
          >
            Clear selection
          </Button>
        </div>
      ) : null}
      {state.prefix && (state.status === "unavailable" || state.status === "offline") ? (
        <Button variant="outline" className="min-h-[44px]" onClick={() => act(retry)}>
          Retry
        </Button>
      ) : null}
    </section>
  );
}

function CheckoutFiles({
  scope,
  checkoutGeneration,
  canMention,
  sharing,
}: EditorScope & { canMention: boolean; sharing?: ShareOptions }) {
  const view = useWorkSessionFiles(scope, checkoutGeneration, canMention);
  return (
    <FilesView {...view} canMention={canMention} editor={{ scope, checkoutGeneration }} sharing={sharing} />
  );
}

interface PanelProps {
  scope: WorkSessionScope;
  userId: string | null;
  checkoutGeneration?: string;
  canMention: boolean;
  canPublish: boolean;
  artifacts: boolean;
  online: boolean;
}
export function FilesPanel(props: PanelProps) {
  const { scope, checkoutGeneration, canMention } = props;
  if (!scope.viewer || !scope.current() || scope.signal.aborted) return null;
  if (!props.artifacts)
    return checkoutGeneration ? (
      <CheckoutFiles scope={scope} checkoutGeneration={checkoutGeneration} canMention={canMention} />
    ) : null;
  return <SessionFiles {...props} />;
}
function SessionFiles({ scope, userId, checkoutGeneration, canMention, canPublish, online }: PanelProps) {
  const { view, refresh, publish, change, access, hide, reviewResult } = useSessionArtifacts(scope, userId);
  const { policy, participants, busy } = view;
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 text-sm [overflow-wrap:anywhere]">
      {checkoutGeneration ? (
        <CheckoutFiles
          scope={scope}
          checkoutGeneration={checkoutGeneration}
          canMention={canMention}
          sharing={canPublish ? { policy, participants, publish, pending: !!busy } : undefined}
        />
      ) : !online ? (
        <p role="status">Host offline. File search and publishing are paused.</p>
      ) : null}
      <ArtifactList
        view={view}
        refresh={refresh}
        change={change}
        access={access}
        hide={hide}
        reviewResult={reviewResult}
      />
    </div>
  );
}
