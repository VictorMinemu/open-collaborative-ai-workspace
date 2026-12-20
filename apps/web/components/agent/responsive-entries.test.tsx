import { CalendarDays } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FixedEntries } from "./fixed-entries";

it("retains stable entry identifiers and a visible name under narrow reflow", () => {
  const labels = ["Meetings", "Your usage", "Approvals", "Notices", "Scheduled", "Files"];
  const html = renderToStaticMarkup(
    <FixedEntries
      entries={labels.map((label, key) => ({
        id: "shortcut-" + key,
        label,
        icon: CalendarDays,
        href: "/agent/" + key,
        active: key === 0,
        testId: "entry-" + key,
      }))}
    />,
  );
  expect(html.match(/aria-current="page"/gu)).toHaveLength(1);
  for (const [index, label] of labels.entries()) {
    expect(html).toContain('aria-label="' + label + '"');
    expect(html).toContain('data-agent-entry="shortcut-' + index + '"');
  }
  expect(html).toContain("max-lg:min-h-11");
  expect(html).toContain("max-lg:whitespace-normal");
  expect(html).toContain("[overflow-wrap:anywhere]");
});

import { PinnedButton } from "../chat/pinned-sheet";
import { ShareAccess } from "../files/share-access";

it("reserves a 44-pixel touch target for the pin count and sharing controls through tablet width", () => {
  const pin = renderToStaticMarkup(<PinnedButton count={12} onClick={() => {}} />);
  expect(pin).toContain("max-lg:min-h-11");
  expect(pin).toContain("max-lg:min-w-11");
  const html = renderToStaticMarkup(
    <ShareAccess
      access={{
        grants: [
          {
            grantId: "a",
            revision: 1,
            role: "editor",
            subject: { kind: "person", id: "b" },
            subjectName: "Reader",
          },
        ],
        readers: [],
      }}
      onAction={() => {}}
      busy={false}
    />,
  );
  expect(html).toContain("Change to viewer");
  expect(html).toContain("Remove access");
  const buttons = html.match(/<button\b[^>]+>/gu) ?? [];
  expect(buttons).toHaveLength(2);
  for (const button of buttons) expect(button).toContain("max-lg:min-h-11");
});
