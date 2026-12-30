"use client";

import "@xterm/xterm/css/xterm.css";
import type { WorkSession, WorkTerminal } from "@ocw/contracts";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Eraser,
  MessageSquarePlus,
  MoreHorizontal,
  PencilLine,
  Plus,
  RotateCw,
  Search,
  SquareTerminal,
  TextSelect,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { useComposerViewport } from "@/components/chat/composer-viewport";
import { useShell } from "@/components/shell/shell-context";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { useIsDesktop, useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
import { type TerminalPlace, terminalStateText } from "@/lib/work-terminals";
import { KeyRow } from "./key-row";
import type { TerminalScreen } from "./screen";
import { connectTerminal, type TerminalConnection, type TerminalSocket } from "./socket";
import { useTerminals } from "./terminals-context";

/** One terminal on screen (ADR-0203): its bar, its output and, on a phone, the keys its keyboard lacks. */

const BAR = "text-muted-foreground max-md:size-11";

export function TerminalPane({
  terminal,
  where,
  main,
  notice,
  sessions,
  place,
  split,
  onHide,
  onStep,
  onRefused,
  onAddToMessage,
}: {
  terminal: WorkTerminal;
  /** "project · computer". */
  where: string;
  /** The page's own terminal: its name is the page's title, and a phone's top bar. */
  main: boolean;
  notice: string | null;
  /** The sessions its output can be added to a message of. */
  sessions: readonly Pick<WorkSession, "id" | "title">[];
  /** Where "New terminal" opens another one; null when it can't. */
  place: TerminalPlace | null;
  /** The button that shows another terminal beside this one. */
  split?: ReactNode;
  /** Takes it off the screen, still running; absent on the page's own. */
  onHide?: () => void;
  onStep: (by: 1 | -1) => void;
  onRefused: () => void;
  onAddToMessage: (sessionId: string, text: string) => void;
}) {
  const { open, rename, restart, close } = useTerminals();
  const { mobileBarSlot } = useShell();
  const desktop = useIsDesktop();
  const touch = useMediaQuery("(pointer: coarse)");
  const root = useComposerViewport();
  const host = useRef<HTMLDivElement>(null);
  const screen = useRef<TerminalScreen | null>(null);
  const socket = useRef<TerminalSocket | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [connection, setConnection] = useState<TerminalConnection>("connecting");
  const [live, setLive] = useState<{
    state: WorkTerminal["state"];
    exitCode: number | null;
    busy: boolean;
    online: boolean;
  }>({ state: terminal.state, exitCode: terminal.exitCode, busy: terminal.busy, online: true });
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const [selected, setSelected] = useState(false);
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<{ at: number; count: number } | null>(null);
  const [ctrl, setCtrl] = useState(false);
  const [link, setLink] = useState<string | null>(null);

  const label = `${terminal.name}, terminal. Shift+F6 leaves it.`;
  const latest = useRef({ onStep, onRefused, label, focus: main && !touch });
  latest.current = { onStep, onRefused, label, focus: main && !touch };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` connects again
  useEffect(() => {
    let gone = false;
    setConnection("connecting");
    setFailed(false);
    void import("./screen").then(
      ({ createScreen }) => {
        if (gone || !host.current) return;
        const view = createScreen(host.current, {
          onInput: (data) => socket.current?.type(data),
          onFit: () => socket.current?.resize(),
          onDrawn: (bytes) => socket.current?.ack(bytes),
          onSelection: (text) => setSelected(text.trim() !== ""),
          onResults: (at, count) => setFound({ at, count }),
          onShortcut: (name) => {
            if (name === "search") setSearching(true);
            else if (name === "leave") menuButton.current?.focus();
            else latest.current.onStep(name === "next" ? 1 : -1);
          },
          onNamedLink: setLink,
        });
        screen.current = view;
        view.label(latest.current.label);
        socket.current = connectTerminal(terminal.id, {
          size: () => view.fit(),
          onState: (frame) => setLive(frame),
          onOutput: (frame) => view.output(frame),
          onStatus: setConnection,
          onRefused: () => latest.current.onRefused(),
        });
        if (latest.current.focus) view.focus();
      },
      () => gone || setFailed(true),
    );
    return () => {
      gone = true;
      socket.current?.close();
      screen.current?.dispose();
      socket.current = null;
      screen.current = null;
    };
  }, [terminal.id, round]);
  useEffect(() => screen.current?.label(label), [label]);
  useEffect(() => {
    if (searching) searchBox.current?.focus();
  }, [searching]);

  const latch = (on: boolean) => {
    setCtrl(on);
    screen.current?.latchCtrl(on, () => setCtrl(false));
  };
  const endSearch = () => {
    setSearching(false);
    setFound(null);
    screen.current?.endSearch();
    screen.current?.focus();
  };
  const paste = async () => {
    try {
      screen.current?.paste(await navigator.clipboard.readText());
    } catch {
      toast.error("Tandem can't read the clipboard here. Paste with the keyboard.");
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(screen.current?.selection() ?? "");
      toast.success("Copied");
      screen.current?.clearSelection();
    } catch {
      toast.error("Tandem can't copy here.");
    }
  };
  const add = (sessionId: string) => onAddToMessage(sessionId, screen.current?.selection() ?? "");
  const again = () => restart(terminal, screen.current?.fit());

  const exited = live.state === "exited";
  const strip = failed
    ? { text: "The terminal didn't load.", action: "Try again" }
    : connection === "ended"
      ? { text: "Open in another window.", action: "Use it here" }
      : connection === "reconnecting"
        ? { text: "Reconnecting…", action: null }
        : connection === "open" && !live.online
          ? { text: "This computer is offline. The terminal comes back when it connects.", action: null }
          : null;
  const Name = main ? "h1" : "h2";
  const title = (
    <div className="min-w-0 flex-1">
      <Name
        title={terminal.name}
        className="truncate font-semibold text-[15px] leading-5 tracking-tight md:text-[14px]"
      >
        {terminal.name}
      </Name>
      <p className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground leading-4">
        <span
          data-testid="terminal-state"
          className={cn(
            "shrink-0 tabular-nums",
            live.busy && !exited && live.online && "text-primary",
            exited && !!live.exitCode && "text-destructive",
          )}
        >
          {terminalStateText(live, !live.online)}
        </span>
        <span className="min-w-0 truncate">· {where}</span>
      </p>
    </div>
  );
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={menuButton}
        render={<Button size="icon-sm" variant="ghost" className={BAR} />}
        aria-label={`Terminal actions for ${terminal.name}`}
        data-testid="terminal-menu"
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem className="md:hidden max-md:min-h-11" onClick={() => setSearching(true)}>
          <Search /> Search
        </DropdownMenuItem>
        <DropdownMenuItem className="max-md:min-h-11" onClick={() => rename(terminal)}>
          <PencilLine /> Rename…
        </DropdownMenuItem>
        <DropdownMenuItem className="max-md:min-h-11" onClick={() => screen.current?.selectAll()}>
          <TextSelect /> Select all
        </DropdownMenuItem>
        <DropdownMenuItem className="max-md:min-h-11" onClick={() => socket.current?.clear()}>
          <Eraser /> Clear
        </DropdownMenuItem>
        {exited ? (
          <DropdownMenuItem className="max-md:min-h-11" onClick={again}>
            <RotateCw /> Restart
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="close-terminal"
          className="max-md:min-h-11"
          onClick={() => close({ ...terminal, busy: live.busy && !exited })}
        >
          <X /> Close
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const plus = place ? (
    <Tooltip content="New terminal">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="New terminal"
        data-testid="terminal-new"
        className={BAR}
        onClick={() => open(place)}
      >
        <Plus />
      </Button>
    </Tooltip>
  ) : null;

  return (
    <section
      ref={root as never}
      aria-label={terminal.name}
      data-testid="terminal-pane"
      data-connection={connection}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background pb-[max(var(--chat-inset,0px),env(safe-area-inset-bottom))]"
    >
      {desktop ? (
        <header className="flex min-h-12 shrink-0 items-center gap-2 border-b py-1.5 pr-2 pl-3">
          <SquareTerminal aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          {title}
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip content="Search">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Search"
                aria-pressed={searching}
                data-testid="terminal-search"
                className={BAR}
                onClick={() => (searching ? endSearch() : setSearching(true))}
              >
                <Search />
              </Button>
            </Tooltip>
            {split}
            {main ? plus : null}
            {menu}
            {onHide ? (
              <Tooltip content="Hide">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Hide ${terminal.name}`}
                  className={BAR}
                  onClick={onHide}
                >
                  <X />
                </Button>
              </Tooltip>
            ) : null}
          </div>
        </header>
      ) : mobileBarSlot && main ? (
        createPortal(
          <div className="flex min-w-0 flex-1 items-center" data-testid="terminal-bar">
            <div className="flex min-w-0 flex-1 px-1">{title}</div>
            {plus}
            {menu}
          </div>,
          mobileBarSlot,
        )
      ) : null}
      {notice ? (
        <p
          role="status"
          data-testid="terminal-notice"
          className="shrink-0 border-b bg-muted/50 px-3 py-1.5 text-[12.5px] text-muted-foreground"
        >
          {notice}
        </p>
      ) : null}
      {searching ? (
        <search className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
          <input
            ref={searchBox}
            type="search"
            aria-label="Search the output"
            placeholder="Search the output"
            autoComplete="off"
            className="h-8 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-[13.5px] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:text-base [&::-webkit-search-cancel-button]:hidden"
            onChange={(e) => {
              if (!e.target.value) setFound(null);
              screen.current?.search(e.target.value, "typing");
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") endSearch();
              else if (e.key === "Enter")
                screen.current?.search(e.currentTarget.value, e.shiftKey ? "next" : "previous");
              else return;
              e.preventDefault();
            }}
          />
          <span role="status" className="shrink-0 px-1 text-[12px] text-muted-foreground tabular-nums">
            {found ? (found.count ? `${Math.max(0, found.at) + 1} of ${found.count}` : "No matches") : null}
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Previous match"
            className={BAR}
            onClick={() => screen.current?.search(searchBox.current?.value ?? "", "previous")}
          >
            <ArrowUp />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Next match"
            className={BAR}
            onClick={() => screen.current?.search(searchBox.current?.value ?? "", "next")}
          >
            <ArrowDown />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Close search"
            className={BAR}
            onClick={endSearch}
          >
            <X />
          </Button>
        </search>
      ) : null}
      {strip ? (
        <div
          role="status"
          data-testid="terminal-strip"
          className="flex min-h-9 shrink-0 items-center justify-between gap-3 border-b bg-muted/50 px-3 text-[12.5px] text-muted-foreground"
        >
          {strip.text}
          {strip.action ? (
            <Button size="sm" variant="ghost" className="max-md:h-11" onClick={() => setRound((n) => n + 1)}>
              {strip.action}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-hidden py-2 pr-1 pl-3">
        <div
          ref={host}
          data-testid="terminal-screen"
          className={cn("h-full w-full overflow-hidden font-mono", !live.online && "opacity-60")}
        />
        {selected ? (
          <div
            data-testid="terminal-selection"
            className="absolute right-4 bottom-3 z-10 flex items-center gap-0.5 rounded-lg border bg-popover p-0.5 text-popover-foreground shadow-md"
          >
            <Button size="sm" variant="ghost" className="max-md:h-11" onClick={() => void copy()}>
              <Copy /> Copy
            </Button>
            <AddToMessage sessions={sessions} onAdd={add} />
          </div>
        ) : null}
      </div>
      {exited ? (
        <div
          role="status"
          data-testid="terminal-exited"
          className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-t bg-muted/40 px-3 text-[13px]"
        >
          <span>{live.exitCode === null ? "Exited" : `Exited with code ${live.exitCode}`}</span>
          <span className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              className="max-md:h-11"
              onClick={() => close({ ...terminal, busy: false })}
            >
              Close
            </Button>
            <Button size="sm" className="max-md:h-11" data-testid="terminal-restart" onClick={again}>
              <RotateCw /> Restart
            </Button>
          </span>
        </div>
      ) : touch || !desktop ? (
        <KeyRow
          ctrl={ctrl}
          onKey={(data) => socket.current?.type(data)}
          onArrow={(which) => screen.current?.arrow(which)}
          onCtrl={() => {
            latch(!ctrl);
            screen.current?.focus();
          }}
          onPaste={() => void paste()}
        />
      ) : null}
      <Dialog open={link !== null} onOpenChange={(on) => (on ? undefined : setLink(null))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Open this link?</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">{link}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col sm:flex-row">
            <Button variant="ghost" className="max-md:h-11 max-sm:w-full" onClick={() => setLink(null)}>
              Cancel
            </Button>
            <Button
              className="max-md:h-11 max-sm:w-full"
              onClick={() => {
                const url = link;
                setLink(null);
                if (url) void import("./screen").then(({ openLink }) => openLink(url));
              }}
            >
              Open
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The person's own step: the text goes to the session's message box, and nowhere until they send it. */
function AddToMessage({
  sessions,
  onAdd,
}: {
  sessions: readonly Pick<WorkSession, "id" | "title">[];
  onAdd: (sessionId: string) => void;
}) {
  const [only] = sessions;
  if (!only) return null;
  if (sessions.length === 1)
    return (
      <Button size="sm" variant="ghost" className="max-md:h-11" onClick={() => onAdd(only.id)}>
        <MessageSquarePlus /> Add to message
      </Button>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" variant="ghost" className="max-md:h-11" />}>
        <MessageSquarePlus /> Add to message
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {sessions.slice(0, 12).map((s) => (
          <DropdownMenuItem key={s.id} className="max-w-72 max-md:min-h-11" onClick={() => onAdd(s.id)}>
            <span className="truncate">{s.title}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
