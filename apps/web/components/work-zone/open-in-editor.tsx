"use client";

import { LocalSessionEditorResult, type WorkSessionFileLookupResult } from "@ocw/contracts";
import { CodeXml } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { type OcwDesktopApi, type SessionEditorInput, useDesktop } from "@/lib/desktop";
import type { WorkSessionScope } from "@/lib/workzone-queries";

type Check = NonNullable<OcwDesktopApi["sessionEditor"]>;
type FileChoice = WorkSessionFileLookupResult["files"][number];
type Entry = Pick<SessionEditorInput, "editor" | "actionId">;
const labels = { vscode: "VS Code", cursor: "Cursor" } as const;

/** Keep the opaque handle in this selection's closure. The daemon admits only
 * one pending editor decision per session, including availability checks. */
export async function prepareSessionEditors(
  scope: WorkSessionScope,
  checkoutGeneration: string,
  file: FileChoice,
  invoke: Check,
  current: () => boolean,
) {
  const valid = () =>
    current() &&
    !!scope.viewer &&
    scope.current() &&
    !scope.signal.aborted &&
    Date.parse(file.expiresAt) > Date.now();
  const target = { sessionId: scope.id, checkoutGeneration, handle: file.handle };
  const entries: Entry[] = [];
  for (const editor of ["vscode", "cursor"] as const) {
    if (!valid()) break;
    const entry = { editor, actionId: crypto.randomUUID() };
    try {
      const reply = LocalSessionEditorResult.parse(
        await invoke({ ...target, ...entry, kind: "editorAvailability" }),
      );
      if (valid() && reply.status === "available") entries.push(entry);
    } catch {
      // A missing or unverified destination stays hidden.
    }
  }
  let used = false;
  return {
    entries: valid() ? entries : [],
    async open(entry: Entry) {
      if (used || !valid() || !entries.includes(entry)) return false;
      used = true;
      try {
        // Dispatch synchronously during the trusted native button click.
        const reply = LocalSessionEditorResult.parse(
          await invoke({ ...target, ...entry, kind: "editorOpen" }),
        );
        return valid() && reply.status === "opened";
      } catch {
        return false;
      }
    },
  };
}

type Choices = Awaited<ReturnType<typeof prepareSessionEditors>>;
export interface EditorScope {
  scope: WorkSessionScope;
  checkoutGeneration: string;
}

export function OpenInEditor({ scope, checkoutGeneration, file }: EditorScope & { file: FileChoice }) {
  const invoke = useDesktop()?.sessionEditor;
  const [choices, setChoices] = useState<Choices>();
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState(false);
  const current = useRef<Choices | undefined>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!invoke) return;
    let live = true;
    const valid = () => live && window.ocwDesktop?.sessionEditor === invoke;
    const prepare = async () => {
      const next = await prepareSessionEditors(scope, checkoutGeneration, file, invoke, valid);
      if (!valid()) return;
      current.current = next;
      setChoices(next);
      setPending(false);
    };
    const timer = setTimeout(() => void prepare(), 0);
    return () => {
      clearTimeout(timer);
      live = false;
      current.current = undefined;
    };
  }, [scope, checkoutGeneration, file, invoke]);

  async function activate(entry: Entry) {
    if (!choices || !invoke || current.current !== choices || pending) return;
    current.current = undefined;
    setPending(true);
    setExpanded(false);
    setFeedback("");
    const opened = await choices.open(entry);
    if (!trigger.current?.isConnected || !scope.current() || scope.signal.aborted) return;
    setFeedback(
      opened ? `Opened in ${labels[entry.editor]}.` : "Editor unavailable. Check the file and try again.",
    );
    const valid = () => !!trigger.current?.isConnected && window.ocwDesktop?.sessionEditor === invoke;
    const next = await prepareSessionEditors(scope, checkoutGeneration, file, invoke, valid);
    if (!valid()) return;
    current.current = next;
    setChoices(next);
    setPending(false);
  }
  if (!invoke || !scope.current() || !choices || (!choices.entries.length && !feedback)) return null;
  return (
    <div className="grid min-w-0 gap-1">
      {choices.entries.length > 0 ? (
        <Popover
          open={expanded}
          onOpenChange={(next) => {
            if (!pending) setExpanded(next);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                ref={trigger}
                variant="outline"
                aria-disabled={pending}
                aria-busy={pending}
                className="min-h-11 h-auto whitespace-normal"
              />
            }
          >
            <CodeXml aria-hidden /> Open in editor
          </PopoverTrigger>
          <PopoverContent align="start" className="grid min-w-40 gap-1 p-1">
            <PopoverTitle className="sr-only">Open in editor</PopoverTitle>
            {choices.entries.map((entry) => (
              <button
                key={entry.actionId}
                type="button"
                data-ocw-session-editor={entry.editor}
                data-ocw-session-id={scope.id}
                data-ocw-checkout-generation={checkoutGeneration}
                data-ocw-editor-action={entry.actionId}
                disabled={pending}
                className="min-h-11 rounded-md px-3 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => void activate(entry)}
              >
                {labels[entry.editor]}
              </button>
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {feedback || (pending ? "Opening file…" : "")}
      </p>
    </div>
  );
}
