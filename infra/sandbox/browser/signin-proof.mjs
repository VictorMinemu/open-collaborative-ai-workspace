// Whether a person is signed in, by facts (ADR-0188). The bot says that the sign-in ended; a changed page or a new cookie
// proves nothing (sites renew their cookies with nobody there), and a session that is not one must never be sealed.
//
// The proof is a comparison: an address of the site is opened in the person's browser and, at the same time, in a clean
// one that belongs to nobody. A site that asks the stranger to sign in and not the person knows the person. So does one
// whose sign-in page keeps the stranger and sends the person on, unless it sends them to a page of this same sign-in
// (`asked`). One address where the person is still asked outweighs any other, unless it asks everybody the very same: a
// form that is shown to members too says nothing. Anything else is "unconfirmed", which is not a no: it is said as it is. Nothing is typed, pressed or kept; both pages close at once.
import { createSignInDriver } from "./signin-form.mjs";
import { hostInSite } from "./site.mjs";
import { createWorld } from "./world.mjs";

const PROOF_MS = 12_000;
const LOAD_MS = 9_000;
const ADDRESSES = 3;
/** A page with less on it than this has not been drawn. */
const DRAWN = 20;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where `url` ends up in `context`, and whether it asks for a sign-in there; null when it did not open. */
async function visit(context, url, { site, door, placeOf, until, schemes }) {
  const page = await context.newPage();
  try {
    const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_MS });
    if (!response || response.status() >= 400) return null;
    const cdp = await context.newCDPSession(page);
    const driver = createSignInDriver({ cdp, world: () => createWorld(cdp, false), loading: () => false });
    let last = null;
    // An app decides where a visitor goes after it loaded: until the page stands still.
    for (let still = 0; still < 3; ) {
      if (Date.now() > until || page.isClosed()) return null;
      await sleep(400);
      const now = await driver.shape().catch(() => null);
      still = now !== null && now === last ? still + 1 : 0;
      last = now;
    }
    const at = page.url();
    if (!schemes.includes(new URL(at).protocol)) return null;
    return {
      place: placeOf(at),
      inSite: hostInSite(site, true, new URL(at).host),
      asks: await driver.asks(door),
      looks: await driver.shape(true),
      drawn: await driver.drawn(DRAWN),
    };
  } catch {
    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * `person`: the browser context of the sign-in; `stranger()`: a clean one. `door`: the last page that asked something;
 * `addresses`: what to try, best first; `asked`: every page of this sign-in (`placeOf`); `schemes`: `http:` only for a
 * page in the clear that the person signed in on by hand.
 */
export async function proveSignIn({ person, stranger, site, door, asked, addresses, placeOf, schemes }) {
  const usable = (url) =>
    typeof url === "string" &&
    URL.canParse(url) &&
    schemes.includes(new URL(url).protocol) &&
    hostInSite(site, true, new URL(url).host);
  const tried = [];
  for (const url of addresses)
    if (usable(url) && !tried.some((a) => placeOf(a) === placeOf(url))) tried.push(url);
  if (tried.length === 0) return "unconfirmed";
  const nobody = await stranger();
  const how = { site, door: door?.marks ?? [], placeOf, schemes, until: Date.now() + PROOF_MS };
  let proved = false;
  let refused = false;
  try {
    const looks = tried.slice(0, ADDRESSES).map(async (url) => {
      const [mine, theirs] = await Promise.all([visit(person, url, how), visit(nobody, url, how)]);
      if (mine?.inSite && mine.asks && !(theirs?.asks && theirs.looks === mine.looks)) refused = true;
      if (!mine?.drawn || !theirs || !mine.inSite || mine.asks || asked.has(mine.place)) return;
      const start = placeOf(url);
      if (theirs.asks || (theirs.drawn && theirs.place === start && mine.place !== start)) proved = true;
    });
    await Promise.race([Promise.all(looks), sleep(PROOF_MS)]);
    return proved && !refused ? "proved" : "unconfirmed";
  } finally {
    await nobody.close().catch(() => {});
  }
}
