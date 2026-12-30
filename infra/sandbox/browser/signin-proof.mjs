// Whether a person is signed in, by facts (ADR-0188). The bot says that the sign-in ended; a changed page or a new cookie
// proves nothing (sites renew their cookies with nobody there), and a session that is not one must never be sealed.
//
// The proof is a comparison: an address of the site is opened in the person's browser and, at the same time, in a clean
// one that belongs to nobody. It counts only when the person's browser STAYS on it without being asked to sign in, and the
// stranger's is asked, there or on a page of this same sign-in. Being sent somewhere is no sign: a site that took the
// password and locked the account sends everybody on to one page, which asks nothing. For the same reason an address the
// person was sent to from another one proves nothing, and the page the sign-in ended on (`here`) only when the page to
// sign in on lets them through too. The addresses are the site's front page and the ones the bot had opened before anybody
// signed in, never one a page or the bot names for the purpose.
//
// One address where the person is still asked outweighs any other, unless it asks everybody the very same: a form that is
// shown to members too says nothing. Anything else is "unconfirmed", which is not a no: it is said as it is. Nothing is
// typed, pressed or kept; both pages close at once.
import { createSignInDriver } from "./signin-form.mjs";
import { hostInSite } from "./site.mjs";
import { createWorld } from "./world.mjs";

const PROOF_MS = 12_000;
const LOAD_MS = 9_000;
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
 * `person`: the browser context of the sign-in; `stranger()`: a clean one. `front`: the site's front page; `here`: where
 * they are now; `opened`: what the bot opened by address before; `door`: the last page that asked something; `asked`:
 * every page of this sign-in (`placeOf`); `schemes`: `http:` only for a page in the clear that the person signed in on by
 * hand.
 */
export async function proveSignIn(facts) {
  const { person, stranger, site, front, here, opened, door, asked, placeOf, schemes } = facts;
  const tried = [];
  for (const url of [front, ...opened, ...(door ? [door.url] : [])]) {
    if (!URL.canParse(url)) continue;
    const { protocol, host, origin, pathname } = new URL(url);
    if (!schemes.includes(protocol) || !hostInSite(site, true, host)) continue;
    const start = placeOf(url);
    if (!tried.some((a) => a.start === start))
      tried.push({ start, url: origin + pathname, front: url === front, mine: null, theirs: null });
  }
  if (tried.length === 0) return "unconfirmed";
  const nobody = await stranger();
  const how = { site, door: door?.marks ?? [], placeOf, schemes, until: Date.now() + PROOF_MS };
  try {
    const looks = tried.map(async (a) => {
      const [mine, theirs] = await Promise.all([visit(person, a.url, how), visit(nobody, a.url, how)]);
      Object.assign(a, { mine, theirs });
    });
    await Promise.race([Promise.all(looks), sleep(PROOF_MS)]);
  } finally {
    await nobody.close().catch(() => {});
  }
  const refused = tried.some(
    ({ mine, theirs }) => mine?.inSite && mine.asks && !(theirs?.asks && theirs.looks === mine.looks),
  );
  // Members are sent home from the page to sign in on: that alone says nothing against the front page.
  const sentTo = (a) =>
    tried.some((b) => b.mine?.place === a.start && b.start !== a.start && !(a.front && asked.has(b.start)));
  // Somewhere else too the person was seen, and at the door they are let through when this is where they were left.
  const elsewhere = (a) => {
    if (a.front) return true;
    if (a.start !== placeOf(here)) return tried.some((b) => b !== a && b.mine);
    const at = door && tried.find((b) => b.start === placeOf(door.url));
    return !!at?.mine && !at.mine.asks;
  };
  const proved = tried.some(
    (a) =>
      a.mine?.drawn &&
      a.mine.inSite &&
      a.mine.place === a.start &&
      !a.mine.asks &&
      !asked.has(a.start) &&
      a.theirs &&
      (a.theirs.asks || asked.has(a.theirs.place)) &&
      elsewhere(a) &&
      !sentTo(a),
  );
  return proved && !refused ? "proved" : "unconfirmed";
}
