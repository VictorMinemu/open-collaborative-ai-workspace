import { SEARCH_CORPORA, type SearchSettingsView } from "@ocw/contracts";

const names = { messages: "Messages", cards: "Board cards", files: "Files", memory: "Memory" };

export function CorpusTable({
  corpora,
  meaning,
}: {
  corpora: SearchSettingsView["corpora"];
  meaning: boolean;
}) {
  return (
    <>
      <div className="overflow-hidden rounded-2xl border bg-card">
        <table className="w-full text-[13px] max-md:block">
          <caption className="sr-only">Indexed items</caption>
          <thead className="text-muted-foreground text-xs max-md:sr-only">
            <tr>
              <th scope="col" className="px-4 py-3 text-left font-medium">
                Kind
              </th>
              <th scope="col" className="px-4 py-3 text-right font-medium">
                Word search
              </th>
              <th scope="col" className="px-4 py-3 text-right font-medium">
                Meaning search
              </th>
            </tr>
          </thead>
          <tbody className="divide-y tabular-nums max-md:block md:border-t">
            {SEARCH_CORPORA.map((id) => {
              const corpus = corpora.find((row) => row.id === id);
              if (!corpus) return null;
              const index = meaning ? corpus.meaning : null;
              const ready = corpus.words.toLocaleString("en");
              return (
                <tr
                  key={id}
                  data-testid="search-corpus"
                  data-corpus={id}
                  className="max-md:grid max-md:gap-1 max-md:px-4 max-md:py-3"
                >
                  <th scope="row" className="text-left font-medium text-sm md:px-4 md:py-3">
                    {names[id]}
                  </th>
                  <td className="max-md:text-xs md:px-4 md:py-3 md:text-right">
                    <span className="md:hidden">Words: ready · </span>
                    <span className="max-md:hidden">Ready · </span>
                    {ready}
                  </td>
                  <td className="max-md:text-xs md:px-4 md:py-3 md:text-right">
                    <div className="flex items-center gap-3 md:justify-end">
                      <span>
                        <span className="md:hidden">Meaning: </span>
                        {index ? (
                          `${index.indexed.toLocaleString("en")} of ${index.total.toLocaleString("en")}`
                        ) : (
                          <>
                            <span aria-hidden>—</span>
                            <span className="sr-only">Not set up</span>
                          </>
                        )}
                      </span>
                      {index && index.total > 0 && index.indexed < index.total ? (
                        <span
                          aria-hidden
                          className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted max-sm:hidden"
                        >
                          <span
                            className="block h-full rounded-full bg-primary"
                            style={{ width: `${(index.indexed * 100) / index.total}%` }}
                          />
                        </span>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-muted-foreground text-xs">
        File text is read from text, Markdown, CSV, JSON, HTML and PDF files up to 5 MB.
      </p>
    </>
  );
}
