import { WORK_TERMINAL_LIMITS, type WorkTerminalOutput } from "@ocw/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type IDisposable, Terminal } from "@xterm/xterm";
import { clampSize } from "@/lib/work-terminals";
import { terminalTheme } from "./theme";

/**
 * What draws one terminal (ADR-0203): xterm over the frames of the socket. Its output is untrusted: it is drawn as text,
 * never as HTML; it reaches neither the clipboard nor the page's title; only http and https links open, and one whose
 * words may hide its address asks first. Loaded only when a terminal is on screen.
 */

export interface ScreenEvents {
  /** What the person typed or pasted, or what a mouse in the terminal says. */
  onInput(data: string): void;
  /** The size that fits this window changed. */
  onFit(): void;
  /** Bytes drawn since the last reset. */
  onDrawn(bytes: number): void;
  onSelection(text: string): void;
  onResults(at: number, count: number): void;
  onShortcut(name: "search" | "next" | "previous" | "leave"): void;
  /** A link a program wrote with words of its own. */
  onNamedLink(url: string): void;
}

export interface TerminalScreen {
  /** The size that fits here. */
  fit(): { cols: number; rows: number };
  output(frame: WorkTerminalOutput): void;
  focus(): void;
  selection(): string;
  clearSelection(): void;
  selectAll(): void;
  paste(text: string): void;
  /** A key of the row a phone lacks, in the mode the program asked for. */
  arrow(which: "A" | "B" | "C" | "D"): void;
  /** The next character typed is sent as Ctrl with it. */
  latchCtrl(on: boolean, onUsed?: () => void): void;
  search(text: string, direction: "next" | "previous" | "typing"): void;
  endSearch(): void;
  label(text: string): void;
  dispose(): void;
}

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

/** http and https only, and nothing a URL parser reads otherwise. */
export function safeLink(text: string): string | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function openLink(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.click();
}

/** What is pasted is text: an escape in it could end the paste early and run the rest. */
export const cleanPaste = (text: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
  text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");

/** Ctrl with a character, as a keyboard sends it; anything Ctrl does not change stays as it is. */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0);
  if (code === 0x20) return "\0";
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code & 0x1f) : data;
}

function fontSize(): number {
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return Math.round((rem / 16) * 13);
}

export function createScreen(host: HTMLElement, events: ScreenEvents): TerminalScreen {
  const mono = getComputedStyle(host).fontFamily || "ui-monospace, monospace";
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    fontFamily: mono,
    fontSize: fontSize(),
    lineHeight: 1.25,
    macOptionClickForcesSelection: true,
    minimumContrastRatio: 4.5,
    screenReaderMode: false,
    scrollback: WORK_TERMINAL_LIMITS.scrollbackLines,
    theme: terminalTheme(),
    linkHandler: {
      activate: (_event, text) => {
        const url = safeLink(text);
        if (url) events.onNamedLink(url);
      },
    },
  });
  const fitAddon = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(search);
  term.loadAddon(
    new WebLinksAddon((_event, text) => {
      const url = safeLink(text);
      if (url) openLink(url);
    }),
  );

  // The computer's own copy of the screen answers a program's questions; several windows answering too would type into it.
  const mute = () => true;
  const { parser } = term;
  const muted: IDisposable[] = [
    parser.registerCsiHandler({ final: "c" }, mute),
    parser.registerCsiHandler({ prefix: ">", final: "c" }, mute),
    parser.registerCsiHandler({ prefix: "=", final: "c" }, mute),
    parser.registerCsiHandler({ prefix: ">", final: "q" }, mute),
    parser.registerCsiHandler({ final: "n" }, mute),
    parser.registerCsiHandler({ prefix: "?", final: "n" }, mute),
    parser.registerCsiHandler({ intermediates: "$", final: "p" }, mute),
    parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, mute),
    parser.registerCsiHandler({ final: "t" }, mute),
    parser.registerDcsHandler({ intermediates: "$", final: "q" }, mute),
    ...[4, 10, 11, 12].map((id) => parser.registerOscHandler(id, (data) => data.includes("?"))),
    // Never the clipboard, whatever a program asks.
    parser.registerOscHandler(52, mute),
  ];

  let ctrl: { onUsed?: (() => void) | undefined } | null = null;
  const type = (data: string) => {
    if (!ctrl || data.length !== 1) return events.onInput(data);
    const { onUsed } = ctrl;
    ctrl = null;
    events.onInput(withCtrl(data));
    onUsed?.();
  };
  term.onData(type);
  term.onBinary((data) => events.onInput(data));
  term.onSelectionChange(() => events.onSelection(term.getSelection()));
  search.onDidChangeResults(({ resultIndex, resultCount }) => events.onResults(resultIndex, resultCount));

  const copy = () => void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    const mac = isMac();
    const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey;
    const key = e.key.toLowerCase();
    const run = (action: () => void) => {
      e.preventDefault();
      e.stopPropagation();
      action();
      return false;
    };
    if (mod && !e.altKey && key === "f") return run(() => events.onShortcut("search"));
    // Tab is the shell's, so the keyboard needs another way out.
    if (e.key === "F6" && e.shiftKey) return run(() => events.onShortcut("leave"));
    const step = mac ? e.metaKey && e.shiftKey : e.ctrlKey && e.altKey;
    if (step && (e.code === "BracketRight" || e.code === "BracketLeft"))
      return run(() => events.onShortcut(e.code === "BracketRight" ? "next" : "previous"));
    if (!mac) {
      // Ctrl+C copies what is selected, and interrupts otherwise. Ctrl+V is the browser's own paste.
      if (e.ctrlKey && !e.altKey && key === "c" && (e.shiftKey || term.hasSelection()))
        return run(() => {
          copy();
          if (!e.shiftKey) term.clearSelection();
        });
      if (e.ctrlKey && !e.altKey && key === "v") return false;
    }
    return true;
  });

  term.open(host);
  const paste = (text: string) => {
    const clean = cleanPaste(text);
    if (clean) term.paste(clean);
  };
  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    paste(e.clipboardData?.getData("text/plain") ?? "");
  };
  host.addEventListener("paste", onPaste, { capture: true });

  // A finger scrolls the output; xterm answers only a wheel.
  let touch: { y: number; rest: number } | null = null;
  const lineHeight = () =>
    (host.querySelector<HTMLElement>(".xterm-screen")?.clientHeight ?? 0) / term.rows || 17;
  const onTouchStart = (e: TouchEvent) => {
    touch = e.touches.length === 1 && e.touches[0] ? { y: e.touches[0].clientY, rest: 0 } : null;
  };
  const onTouchMove = (e: TouchEvent) => {
    const y = e.touches[0]?.clientY;
    if (!touch || y === undefined) return;
    const moved = touch.rest + (touch.y - y) / lineHeight();
    const lines = Math.trunc(moved);
    touch = { y, rest: moved - lines };
    if (lines) term.scrollLines(lines);
    e.preventDefault();
  };
  host.addEventListener("touchstart", onTouchStart, { passive: true });
  host.addEventListener("touchmove", onTouchMove, { passive: false });

  let disposed = false;
  let drawn = 0;
  let writing = 0;
  const waiting: WorkTerminalOutput[] = [];
  /** xterm draws later what it is given, but clears and resizes at once: those two wait for what came before them. */
  function drain() {
    while (!disposed) {
      const frame = waiting[0];
      if (!frame) return;
      const resized = term.cols !== frame.cols || term.rows !== frame.rows;
      if (writing && (frame.kind === "reset" || resized)) return;
      waiting.shift();
      if (frame.kind === "reset") {
        term.reset();
        drawn = 0;
      }
      if (resized) term.resize(frame.cols, frame.rows);
      const bytes = frame.payload.length;
      if (!bytes) continue;
      writing++;
      term.write(frame.payload, () => {
        writing--;
        if (disposed) return;
        drawn += bytes;
        events.onDrawn(drawn);
        drain();
      });
    }
  }
  const repaint = () => {
    term.options.theme = terminalTheme();
    const size = fontSize();
    if (term.options.fontSize !== size) {
      term.options.fontSize = size;
      events.onFit();
    }
  };
  const look = new MutationObserver(repaint);
  look.observe(document.documentElement, { attributes: true });
  let last = "";
  const measure = () => {
    const { cols, rows } = fit();
    if (`${cols}x${rows}` === last || !host.clientWidth || !host.clientHeight) return;
    last = `${cols}x${rows}`;
    events.onFit();
  };
  const room = new ResizeObserver(measure);
  room.observe(host);
  // The page's own font arrives after the first measure.
  void document.fonts?.ready.then(() => {
    if (!disposed) {
      term.clearTextureAtlas();
      measure();
    }
  });

  function fit() {
    const size = fitAddon.proposeDimensions();
    return clampSize(size?.cols ?? 80, size?.rows ?? 24);
  }
  const decorations = () => {
    const accent = terminalTheme().cursor ?? "#888888";
    return {
      matchBackground: "#7c6cf2",
      matchOverviewRuler: accent,
      activeMatchBackground: "#e3a008",
      activeMatchColorOverviewRuler: accent,
    };
  };

  return {
    fit,
    output(frame) {
      waiting.push(frame);
      drain();
    },
    focus: () => term.focus(),
    selection: () => term.getSelection(),
    clearSelection: () => term.clearSelection(),
    selectAll: () => term.selectAll(),
    paste,
    arrow: (which) => type(`\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${which}`),
    latchCtrl(on, onUsed) {
      ctrl = on ? { onUsed } : null;
    },
    search(text, direction) {
      if (!text) return search.clearDecorations();
      const options = { decorations: decorations(), incremental: direction === "typing" };
      if (direction === "previous" || direction === "typing") search.findPrevious(text, options);
      else search.findNext(text, options);
    },
    endSearch() {
      search.clearDecorations();
      term.clearSelection();
    },
    label(text) {
      term.textarea?.setAttribute("aria-label", text);
    },
    dispose() {
      disposed = true;
      look.disconnect();
      room.disconnect();
      host.removeEventListener("paste", onPaste, { capture: true });
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      for (const m of muted) m.dispose();
      term.dispose();
    },
  };
}
