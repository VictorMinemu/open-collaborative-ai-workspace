import { expect, type Page } from "@playwright/test";

/** Cover the whole document, including the inert surface behind a pinned conversation. */
export async function expectRevokedChannel(page: Page, previous: string) {
  const lost = page.getByTestId("channel-access-lost");
  await expect(lost.locator("h1")).toHaveText("Channel unavailable");
  await expect(lost.locator("h2")).toHaveText("You no longer have access to this channel.");
  await expect(page.getByTestId("channel-title")).toHaveCount(0);
  await expect(page.getByText(previous)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: previous, includeHidden: true })).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate((label) => {
        const attributes = ["title", "aria-label", "aria-description", "alt"];
        return (
          document.title.includes(label) ||
          Array.from(
            document.querySelectorAll("title, [title], [aria-label], [aria-description], [alt]"),
          ).some(
            (el) =>
              (el.tagName.toLowerCase() === "title" && el.textContent?.includes(label)) ||
              attributes.some((key) => el.getAttribute(key)?.includes(label)),
          )
        );
      }, previous),
    )
    .toBe(false);
}
