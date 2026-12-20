"use client";
import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatJson, type JsonFile, parseJsonFile } from "@/lib/json-model";
import { CodeView } from "./code-view";
import { JsonTree } from "./json-tree";

function JsonLines({ file }: { file: Extract<JsonFile, { kind: "lines" }> }) {
  const [open, setOpen] = useState(new Set<number>());
  return (
    <div
      data-testid="json-lines"
      className="scrollbar-thin min-h-0 flex-1 divide-y overflow-auto px-3 text-[13px]"
    >
      {file.capped ? (
        <div data-testid="json-lines-capped" className="py-2 text-muted-foreground">
          Showing the first 1,000 lines.
        </div>
      ) : null}
      {file.lines.map((row) =>
        row.valid ? (
          <details
            key={row.line}
            onToggle={(e) => {
              const shown = e.currentTarget.open;
              setOpen((prev) => {
                const next = new Set(prev);
                if (shown) next.add(row.line);
                else next.delete(row.line);
                return next;
              });
            }}
          >
            <summary className="cursor-pointer py-2 font-mono text-muted-foreground text-xs max-lg:min-h-11">
              Line {row.line} ·{" "}
              {Array.isArray(row.value)
                ? row.value.length + " items"
                : row.value && typeof row.value === "object"
                  ? Object.keys(row.value).length + " keys"
                  : String(row.value).slice(0, 120)}
            </summary>
            {open.has(row.line) ? <JsonTree name={"Line " + row.line} value={row.value} /> : null}
          </details>
        ) : (
          <div key={row.line} className="py-2 text-amber-900 dark:text-amber-300">
            Line {row.line}: not valid JSON<pre className="whitespace-pre-wrap break-words">{row.text}</pre>
          </div>
        ),
      )}
    </div>
  );
}

export function JsonBody({ name, text }: { name: string; text: string }) {
  const file = useMemo(() => parseJsonFile(name, text), [name, text]);
  const [mode, setMode] = useState("tree");
  const raw = useRef<HTMLDivElement>(null);
  const current = file.kind === "invalid" ? "raw" : mode;
  const formatted = useMemo(
    () => (current === "formatted" && file.kind === "tree" ? formatJson(file.value, true) : null),
    [file, current],
  );
  return (
    <>
      <Tabs
        value={current}
        onValueChange={(v) => setMode(String(v))}
        className="shrink-0 border-b px-3 py-2"
        data-testid="json-mode"
      >
        <TabsList aria-label="JSON view">
          {["tree", "formatted", "raw"].map((option) => (
            <TabsTrigger
              key={option}
              value={option}
              data-testid={"json-mode-" + option}
              disabled={
                (file.kind === "invalid" && option !== "raw") ||
                (file.kind === "lines" && option === "formatted")
              }
            >
              {option[0]?.toUpperCase()}
              {option.slice(1)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {file.kind === "invalid" ? (
        <div
          data-testid="json-invalid"
          role="alert"
          className="flex flex-wrap items-center gap-1 border-b bg-amber-400/10 px-3 py-1 text-amber-900 text-[13px] dark:text-amber-300"
        >
          Not valid JSON: line {file.line}, column {file.column}.
          <Button
            size="sm"
            className="max-lg:min-h-11"
            variant="ghost"
            onClick={() => {
              const line = raw.current?.querySelector<HTMLElement>("pre > span:nth-child(" + file.line + ")");
              if (!line) return;
              line.tabIndex = -1;
              line.focus();
              line.scrollIntoView({ block: "center" });
            }}
          >
            Go to line
          </Button>
        </div>
      ) : null}
      {current === "tree" && file.kind === "tree" ? (
        <JsonTree name={name} value={file.value} />
      ) : current === "tree" && file.kind === "lines" ? (
        <JsonLines file={file} />
      ) : (
        <div
          className="flex min-h-0 flex-1 flex-col"
          ref={raw}
          data-testid={current === "formatted" ? "json-formatted" : "json-raw"}
        >
          {current === "formatted" && formatted === null ? (
            <p className="px-3 py-2 text-muted-foreground text-xs">
              Too deeply nested to format. Showing raw text.
            </p>
          ) : null}
          <CodeView text={formatted ?? text} kind="code" name={name} />
        </div>
      )}
    </>
  );
}
