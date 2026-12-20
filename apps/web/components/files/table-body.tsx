"use client";
import { parseDelimited, type TableDocument, type TableSheet } from "@ocw/contracts";
import { Info } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { cycleSort, detectHeader, displayRows, type TableSort } from "@/lib/table-model";
import { CodeView } from "./code-view";
import { DataGrid, SheetTabs, TablePager, TableToolbar } from "./table-parts";

interface TableProps {
  name: string;
  source: "text" | "book";
  document: TableDocument;
  truncated?: string | undefined;
  onDownload?: (() => void) | undefined;
}

export function TableBody({ name, source, document, truncated, onDownload }: TableProps) {
  const [index, setIndex] = useState(() => document.sheets.findIndex((s) => !s.hidden));
  const [input, setInput] = useState("");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setFilter(input), 150);
    return () => clearTimeout(timer);
  }, [input]);
  const sheet = document.sheets[index];
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="table-body"
      data-source={source}
      data-sheet={index}
    >
      {source === "book" ? <SheetTabs sheets={document.sheets} index={index} onChange={setIndex} /> : null}
      {sheet ? (
        <SheetPage
          key={index}
          {...{ name, sheet, input, setInput, filter, document, source, truncated, onDownload }}
        />
      ) : (
        <p className="m-auto p-4 text-muted-foreground text-sm">All sheets are hidden.</p>
      )}
    </div>
  );
}

function SheetPage({
  name,
  sheet,
  input,
  setInput,
  filter,
  document,
  source,
  truncated,
  onDownload,
}: TableProps & { sheet: TableSheet; input: string; setInput: (text: string) => void; filter: string }) {
  const [header, setHeader] = useState(() => detectHeader(sheet.rows));
  const [sort, setSort] = useState<TableSort>(null);
  const [page, setPage] = useState(0);
  const view = useMemo(
    () => displayRows(sheet.rows, { page, filter, sort, header }),
    [sheet, page, filter, sort, header],
  );
  const setQuery = (value: string) => {
    setInput(value);
    setPage(0);
  };
  const notes =
    source === "book"
      ? [
          document.macro
            ? "Values as last saved in the file. Macros never run."
            : "Values as last saved in the file.",
          document.converted ? "Converted from " + document.converted + " to show it." : "",
        ].filter(Boolean)
      : [];
  const limit = truncated ?? (document.bookTruncated ? "book" : sheet.truncated ? "sheet" : undefined);
  return (
    <>
      {notes.length || limit ? (
        <div
          className="flex shrink-0 items-start gap-1.5 border-b px-3 py-1.5 text-muted-foreground text-xs"
          data-testid="table-notes"
        >
          <Info className="mt-0.5 size-3 shrink-0" />
          <div>
            {notes.length ? notes.join(" · ") + " " : null}
            {limit ? (
              <span data-testid="table-truncated" data-reason={limit}>
                Showing the first {sheet.rows.length.toLocaleString("en-US")} rows and up to {sheet.columns}{" "}
                columns. Some data was cut short.{" "}
              </span>
            ) : null}
          </div>
          {limit && onDownload ? (
            <button className="ml-auto shrink-0 underline max-lg:min-h-11" type="button" onClick={onDownload}>
              Download
            </button>
          ) : null}
        </div>
      ) : null}
      <TableToolbar
        view={view}
        filter={input}
        setFilter={setQuery}
        first={sheet.rows[0]}
        header={header}
        setHeader={(value) => {
          setHeader(value);
          setPage(0);
          setSort(null);
        }}
      />
      {view.total > 0 ? (
        <>
          <DataGrid
            key={[filter, header, page, sort?.column, sort?.direction].join(" ")}
            name={name}
            sheet={sheet}
            view={view}
            filter={filter}
            header={header}
            sort={sort}
            onSort={(col) => {
              setSort(cycleSort(sort, col));
              setPage(0);
            }}
          />
          <TablePager view={view} onPage={setPage} />
        </>
      ) : (
        <div className="m-auto grid justify-items-center gap-2 px-4 text-center text-muted-foreground text-[13px]">
          {filter ? (
            <>
              No rows match “{filter}”.
              <Button data-testid="table-clear-filter" size="sm" variant="ghost" onClick={() => setQuery("")}>
                Clear filter
              </Button>
            </>
          ) : (
            <>This sheet is empty.</>
          )}
        </div>
      )}
    </>
  );
}

export function DelimitedBody({
  name,
  text,
  source,
  partial = false,
  onDownload,
}: {
  name: string;
  text: string;
  source: boolean;
  partial?: boolean;
  onDownload?: (() => void) | undefined;
}) {
  const [force, setForce] = useState(false);
  const { document, error, truncated } = useMemo(() => {
    const parsed = parseDelimited(text, /\.tsv$/iu.test(name) ? { delimiter: "\t" } : {});
    const rows = parsed.rows;
    const truncated = partial ? "size" : Object.keys(parsed.truncated)[0];
    const sheet = {
      name,
      hidden: false,
      rows,
      columns: rows.reduce((n, v) => Math.max(n, v.length), 0),
      truncated: !!truncated,
    };
    return { document: { sheets: [sheet], bookTruncated: false }, error: parsed.error, truncated };
  }, [name, partial, text]);
  const invalid = error && !partial && !force;
  return (
    <>
      {invalid ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-1 border-b bg-amber-400/10 px-3 py-1 text-amber-900 text-[13px] dark:text-amber-300"
          data-testid="table-parse-error"
        >
          This file isn't a valid table: line {error.line} has an unclosed quote.
          {!source ? (
            <Button size="sm" className="max-lg:min-h-11" variant="ghost" onClick={() => setForce(true)}>
              View table anyway
            </Button>
          ) : null}
        </div>
      ) : null}
      {source || invalid ? (
        <CodeView kind="text" text={text} name={name} />
      ) : (
        <TableBody
          name={name}
          source="text"
          document={document}
          truncated={truncated}
          onDownload={onDownload}
        />
      )}
    </>
  );
}
