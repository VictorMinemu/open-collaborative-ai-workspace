// Whether a person is signed in, by facts (ADR-0188). The bot says that the sign-in ended; a changed page or a new cookie
// proves nothing (sites renew their cookies with nobody there), and a session that is not one must never be sealed.
//
// The proof is a comparison: an address of the site is opened in the person's browser and in a clean one that belongs to
// nobody. It counts only when the person's browser STAYS on that very address without being asked to sign in, and the
// stranger's is asked, there or on a page of this same sign-in. Being sent somewhere is no sign: a site that took the
// password and locked the account sends everybody on to one page, which asks nothing. For the same reason an address the
// person was sent to from another one proves nothing, nor the same page shown at two addresses, and the page the sign-in
// ended on (`here`) only when the page to sign in on lets them through too.
//
// Opening an address can do something: a link in a message may sign whoever opens it into another account, or out. So the
// person's browser goes to the site's front page and to the page that asked, and only when that settles nothing to one of
// the last addresses the bot had opened before, once the clean browser was asked to sign in there: whoever is asked was not
// let in by the address itself. That one has to hold twice, because the first visit may have ended the session. No page
// and no bot names an address for this, and none is opened with what followed its `?`.
//
// The page that asks starts over for some sites: whoever opens it is signed out. So nothing is opened beside anything else
// in the person's browser, and after that page the front page has to hold once more. It is opened all the same: without it a
// notice shown in the place of every page would pass for the front page.
//
// One address where the person is still asked outweighs any other, unless it asks everybody the very same: a form that is
// shown to members too says nothing. Anything else is "unconfirmed", which is not a no: it is said as it is. Nothing is
// typed, pressed or kept; every page closes at once.
import { createSignInDriver } from "./signin-form.mjs";
import { hostInSite } from "./site.mjs";
import { createWorld } from "./world.mjs";

const PROOF_MS = 25_000;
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
      // A route or a query it was given on the way is another page: an app can lock somebody out in either.
      stayed: placeOf(at) === placeOf(url) && !new URL(at).search && !/^#./.test(new URL(at).hash),
      inSite: hostInSite(site, true, new URL(at).host),
      asks: await driver.asks(door),
      form: await driver.asksFor(door),
      says: await driver.shape(true),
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
 * they are now, and `hereSays` what it looks like; `opened`: what the bot opened by address before; `door`: the last page
 * that asked something; `asked`: every page of this sign-in (`placeOf`); `schemes`: `http:` only for a page in the clear
 * that the person signed in on by hand.
 */
export async function proveSignIn(facts) {
  const { person, stranger, site, front, here, hereSays, opened, door, asked, placeOf, schemes } = facts;
  const tried = [];
  for (const url of [front, ...(door ? [door.url] : []), ...opened]) {
    if (!URL.canParse(url)) continue;
    const { protocol, host, origin, pathname } = new URL(url);
    if (!schemes.includes(protocol) || !hostInSite(site, true, host)) continue;
    const start = placeOf(url);
    const kind = url === front ? "front" : url === door?.url ? "door" : "opened";
    if (!tried.some((a) => a.start === start))
      tried.push({ start, url: origin + pathname, kind, mine: null, theirs: null });
  }
  if (tried.length === 0) return "unconfirmed";
  const how = { site, door: door?.marks ?? [], placeOf, schemes, until: Date.now() + PROOF_MS };
  const refused = () =>
    tried.some(
      ({ mine, theirs }) => mine?.inSite && mine.asks && !(theirs?.asks && theirs.form === mine.form),
    );
  const others = (a) => tried.filter((b) => b !== a && b.mine);
  // Members are sent home from the page to sign in on: that alone says nothing against the front page.
  const sentTo = (a) =>
    others(a).some((b) => b.mine.place === a.start && !(a.kind === "front" && asked.has(b.start)));
  // Somewhere else too the person was seen, and at the door they are let through when this is where they were left.
  const elsewhere = (a) => {
    if (a.kind === "front") return true;
    if (a.start !== placeOf(here)) return others(a).length > 0;
    const at = door && tried.find((b) => b.start === placeOf(door.url));
    return !!at?.mine && !at.mine.asks;
  };
  const strangerAsked = (a) => !!a.theirs && (a.theirs.asks || asked.has(a.theirs.place));
  const proves = (a) =>
    !!a.mine?.drawn &&
    a.mine.inSite &&
    a.mine.stayed &&
    !a.mine.asks &&
    !asked.has(a.start) &&
    strangerAsked(a) &&
    elsewhere(a) &&
    !sentTo(a) &&
    // The same page at another address of its own, in place of what each should show.
    !others(a).some((b) => b.mine.stayed && b.mine.says === a.mine.says);
  // One stranger for each: an address may sign its visitor in.
  const clean = await Promise.all(tried.map(() => stranger()));
  const at = (kind) => tried.find((a) => a.kind === kind);
  /** Opens it in the person's browser. False: they are asked to sign in. */
  const seen = async (a) => {
    a.mine = await visit(person, a.url, how);
    return !refused();
  };
  const look = async () => {
    const home = at("front");
    await Promise.all([
      ...tried.map(async (a, i) => {
        a.theirs = await visit(clean[i], a.url, how);
      }),
      home && seen(home),
    ]);
    if (refused()) return false;
    const way = at("door");
    if (way && !(await seen(way))) return false;
    // Signed in at another company, or a page that opens for no member or still asks them: nothing yet tells the front page
    // from a notice.
    if ((!way?.mine || way.mine.asks) && placeOf(here) !== home?.start && home?.mine?.says === hereSays)
      return false;
    if (home && proves(home)) return (await seen(home)) && proves(home);
    for (const a of tried.filter((x) => x.kind === "opened" && strangerAsked(x))) {
      for (let times = 0; times < 2; times += 1) {
        if (!(await seen(a))) return false;
        if (!proves(a)) break;
        if (times === 1) return true;
      }
    }
    return false;
  };
  try {
    return (await Promise.race([look(), sleep(PROOF_MS)])) === true ? "proved" : "unconfirmed";
  } finally {
    await Promise.all(clean.map((c) => c.close().catch(() => {})));
  }
}
