"use client";

import type { Project, WorkTerminal, WorkTerminalDevice } from "@ocw/contracts";
import { WORK_TERMINAL_LIMITS, WorkTerminalName } from "@ocw/contracts";
import { usePathname, useRouter } from "next/navigation";
import { createContext, type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { errorMessage } from "@/lib/api";
import {
  clampSize,
  openTerminalOf,
  type TerminalPlace,
  terminalHref,
  useTerminalMutations,
  useWorkTerminalList,
} from "@/lib/work-terminals";
import { useProjects } from "@/lib/workzone-queries";

/**
 * The person's terminals for the whole Work Zone (ADR-0203): one list, and one place for what can be done with them.
 * Without the provider, or while the organization has terminals off, there are none and every menu stays as it was.
 */

export interface TerminalsValue {
  /** False until the list was read once. */
  ready: boolean;
  terminals: readonly WorkTerminal[];
  devices: readonly WorkTerminalDevice[];
  projects: readonly Project[] | undefined;
  /** Opens one there and shows it; `beside` keeps the page and hands it over instead. */
  open(place: TerminalPlace, beside?: (terminal: WorkTerminal) => void): void;
  restart(terminal: WorkTerminal, size?: { cols: number; rows: number }): void;
  rename(terminal: WorkTerminal): void;
  /** Asks first while a program is running in it. */
  close(terminal: WorkTerminal): void;
}

const none = () => {};
const EMPTY: TerminalsValue = {
  ready: false,
  terminals: [],
  devices: [],
  projects: undefined,
  open: none,
  restart: none,
  rename: none,
  close: none,
};
export const TerminalsContext = createContext<TerminalsValue>(EMPTY);
export const useTerminals = () => useContext(TerminalsContext);

/** About what the page will have; the terminal takes its real size as soon as it is on screen. */
const firstSize = () => clampSize((window.innerWidth - 320) / 8, (window.innerHeight - 120) / 17);

export function TerminalsProvider({ children }: { children: ReactNode }) {
  const list = useWorkTerminalList();
  const projects = useProjects().data;
  const { open, rename, restart, close } = useTerminalMutations();
  const router = useRouter();
  const pathname = usePathname();
  const path = useRef(pathname);
  path.current = pathname;
  const [naming, setNaming] = useState<WorkTerminal | null>(null);
  const [closing, setClosing] = useState<WorkTerminal | null>(null);
  const opening = useRef(false);

  const end = (terminal: WorkTerminal) => {
    close.mutate(terminal.id, { onError: (error) => toast.error(errorMessage(error)) });
    setClosing(null);
    // The page of a terminal that is gone: the next one, or the Work Zone.
    if (openTerminalOf(path.current) !== terminal.id) return;
    const rest = (list.data?.terminals ?? []).filter((t) => t.id !== terminal.id);
    const next = rest.find((t) => t.projectId === terminal.projectId) ?? rest[0];
    router.replace(next ? terminalHref(next.id) : "/work-zone");
  };
  const actions = {
    open(place: TerminalPlace, beside?: (terminal: WorkTerminal) => void) {
      if (opening.current) return;
      opening.current = true;
      open.mutate(
        {
          projectId: place.projectId,
          ...(place.sessionId ? { sessionId: place.sessionId } : {}),
          ...firstSize(),
        },
        {
          onSuccess: (terminal) => (beside ? beside(terminal) : router.push(terminalHref(terminal.id))),
          onError: (error) => toast.error(errorMessage(error)),
          onSettled: () => {
            opening.current = false;
          },
        },
      );
    },
    restart: (terminal: WorkTerminal, size = firstSize()) =>
      restart.mutate({ id: terminal.id, ...size }, { onError: (error) => toast.error(errorMessage(error)) }),
    rename: setNaming,
    close: (terminal: WorkTerminal) => (terminal.busy ? setClosing(terminal) : end(terminal)),
  };
  const latest = useRef(actions);
  latest.current = actions;
  const { data, isSuccess } = list;
  const value = useMemo<TerminalsValue>(
    () => ({
      ready: isSuccess,
      terminals: data?.terminals ?? EMPTY.terminals,
      devices: data?.devices ?? EMPTY.devices,
      projects,
      open: (...a) => latest.current.open(...a),
      restart: (...a) => latest.current.restart(...a),
      rename: (t) => latest.current.rename(t),
      close: (t) => latest.current.close(t),
    }),
    [data, isSuccess, projects],
  );

  return (
    <TerminalsContext.Provider value={value}>
      {children}
      {naming ? (
        <RenameTerminalDialog
          key={naming.id}
          terminal={naming}
          pending={rename.isPending}
          error={rename.error ? errorMessage(rename.error) : null}
          onClose={() => {
            rename.reset();
            setNaming(null);
          }}
          onSave={(name) => rename.mutate({ id: naming.id, name }, { onSuccess: () => setNaming(null) })}
        />
      ) : null}
      <Dialog open={closing !== null} onOpenChange={(on) => (on ? undefined : setClosing(null))}>
        <DialogContent data-testid="close-terminal-dialog">
          <DialogHeader>
            <DialogTitle>Close {closing?.name}?</DialogTitle>
            <DialogDescription>The program running in it will stop.</DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col sm:flex-row">
            <Button variant="ghost" className="max-md:h-11 max-sm:w-full" onClick={() => setClosing(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="max-md:h-11 max-sm:w-full"
              data-testid="close-terminal-confirm"
              onClick={() => closing && end(closing)}
            >
              Close terminal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TerminalsContext.Provider>
  );
}

function RenameTerminalDialog({
  terminal,
  pending,
  error,
  onSave,
  onClose,
}: {
  terminal: WorkTerminal;
  pending: boolean;
  error: string | null;
  onSave: (name: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(terminal.name);
  const input = useRef<HTMLInputElement>(null);
  const id = `rename-terminal-${terminal.id}`;
  const parsed = WorkTerminalName.safeParse(value);
  const problem = parsed.success
    ? error
    : value.trim()
      ? `Use at most ${WORK_TERMINAL_LIMITS.nameMax} characters.`
      : "Enter a name.";
  return (
    <Dialog open onOpenChange={(on) => (on || pending ? undefined : onClose())}>
      <DialogContent
        data-testid="rename-terminal-dialog"
        initialFocus={() => {
          input.current?.select();
          return input.current ?? true;
        }}
      >
        <DialogHeader>
          <DialogTitle>Rename terminal</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!parsed.success || pending) return;
            if (parsed.data === terminal.name) onClose();
            else onSave(parsed.data);
          }}
        >
          <FormField id={id} label="Name" error={problem ?? undefined}>
            <Input
              id={id}
              ref={input}
              value={value}
              autoComplete="off"
              disabled={pending}
              aria-invalid={!!problem}
              aria-describedby={describedBy(id, problem ?? undefined)}
              className="max-md:h-11 max-md:text-base"
              onChange={(e) => setValue(e.currentTarget.value)}
            />
          </FormField>
          <DialogFooter className="flex-col sm:flex-row">
            <Button
              type="button"
              variant="ghost"
              className="max-md:h-11 max-sm:w-full"
              disabled={pending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" className="max-md:h-11 max-sm:w-full" disabled={pending || !parsed.success}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
