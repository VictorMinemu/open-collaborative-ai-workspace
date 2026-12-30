# How to write a mini app

An app is one HTML page plus the collections (tables) it declares. Tandem runs it in a closed frame, keeps its rows and
shows it to everyone it is shared with. You write the page; there is no build step and no server code.

## Before you write

Work out what the person wants to do with it, who will use it and on what device. Decide the collections first. Pick a
short plain name and one emoji. Write every word of the app in the person's language, without technical terms. Make it
useful at once: the main list first, one clear main button, a helpful empty state. It must work at 360 px wide.

## Collections

```json
[{ "key": "trucks", "label": "Trucks", "sees": "everyone", "changes": "everyone", "adds": "everyone",
   "fields": [{ "key": "plate", "label": "Plate", "type": "text", "required": true }] }]
```

- `key`: lowercase letters, numbers and `_`. Up to 20 collections with 40 fields each.
- `type`: text, long_text, number, boolean, date (2027-01-31), datetime (2027-01-31T09:30:00Z), choice, choices (both
  with `choices`), person (a person's id), link, json, files (up to 10 photos or files of 25 MB each).
- `sees`: everyone, author_and_editors or author. It can be narrowed later but never widened, so choose with care.
- `changes`: everyone, author_and_editors, author or editors. `adds`: everyone or editors. An app's editors are its owner
  and whoever the owner lets edit it.
- Every row also has `id`, `version`, `author`, `created_at`, `updated_at` and `work`. Never declare those.
- To point at a row of another collection, store its id in a text field.
- Changing fields never deletes rows. A value that no longer fits its field is hidden, not lost.

## The page

Plain HTML with one `<style>` and one `<script>`. No `<html>`, `<head>` or `<body>`. Tandem's base style already dresses
headings, forms, buttons, tables and dialogs in light and dark. Use its variables (`--bg --panel --text --muted --line
--accent --on-accent --good --warn --bad --radius --space`) and classes (`row between end stack card badge good warn bad
primary danger muted small empty`), and add only the CSS the app needs.

Inside the script, everything goes through `ocw`:

```js
await ocw.db.list("trucks", { where: { status: "Active" }, sort: ["-created_at"], search: "abc", limit: 100, offset: 0 });
// rows are plain objects: row.plate, row.id, row.author, row.can_change. The list has .total. At most 200 at a time.
await ocw.db.get("trucks", id);                       // the row or null
await ocw.db.add("trucks", { plate: "1234 ABC" });    // the new row
await ocw.db.update("trucks", row, { plate: "…" });   // only the fields that change; pass the row you read
await ocw.db.remove("trucks", row);
const stop = ocw.db.watch("trucks", { sort: ["plate"] }, (rows) => draw(rows)); // now and after every change
await ocw.db.summary("trucks", { by: "status", sum: "cost" }); // [{ key, count, sum }]
await ocw.db.count("trucks", { status: "Active" });
```

`where` is an object, or a list of `{ field, op, value }` with op eq, ne, lt, lte, gt, gte, in, contains, empty or
not_empty. Also: `ocw.me` ({ id, name }), `ocw.role`, `ocw.can_edit`, `ocw.name(personId)`, `await ocw.people()`,
`ocw.toast(text, "error")`, `await ocw.confirm(text, { yes, no, danger })`, `ocw.open(url)`,
`ocw.download("list.csv", text)`.

Build HTML with ``ocw.html`<b>${value}</b>` ``: values are escaped, and lists of `ocw.html` pieces nest. Never join text
from rows into HTML by hand.

## Photos and files

A field of type `files` takes what a file input gives and uploads it. A row that is read has a list there of
`{ id, name, type, size, image, width, height }`.

```js
await ocw.db.add("trucks", { plate, photos: [...input.files] });              // <input type="file" accept="image/*" multiple>
await ocw.db.update("trucks", row, { photos: [...row.photos, ...input.files] }); // keep the old ones, add new
await ocw.db.update("trucks", row, { photos: row.photos.filter((f) => f.id !== id) });
ocw.html`<img data-file="${f.id}" alt="${f.name}">`; // Tandem fills it in. data-size="large" for a big one
ocw.view(f);                                         // a photo large over the app; any other file is saved
await ocw.picture(f, "large");                       // its address, for a canvas
```

Only `f.image` files have a picture; show the name of the rest. `<div class="thumbs">` lays them out in small squares.
Disable the save button while files upload.

## Connected services

An app can use services the company connected to Tandem (a CRM, a calendar, a spreadsheet), and only those. Look for them
with the action `services`, then ask again with `service` and `tools` to see what each tool takes. Declare what the page
uses next to `collections`:

```json
"services": [{ "key": "crm", "service": "HubSpot", "tools": ["search_contacts", "create_note"] }]
```

```js
const { data, text, truncated } = await ocw.service("crm").call("search_contacts", { query: "Ana", limit: 20 });
```

`data` is the answer when it is JSON, else null; `text` is what the service said. Every person uses their own account, so
two people can see different things. Tandem asks them once whether the app may use it, and shows them each call that
changes something before it is sent: never build that question yourself, and never make such a call by itself when the page
opens. The call throws when they say no, have no account or the service refuses: say it with `error.message` where the
result would be, with a button to try again, and keep the rest of the app working.

- Declare only the tools the page needs. Do not ask the person for a key or an address.
- An answer is cut at 32 KB (`truncated`): ask for few fields and small pages. At most 60 calls a minute for each person,
  so read when something is opened or searched, not in a loop.
- What was read with one person's account may be private. Do not store it in a collection others see unless the person
  asked for exactly that.

## Work on a row

When a person has a list reviewed every night (`ocw_apps`, action `review`), Tandem investigates what people write there
in a project, and says on each row how far it is. The app only shows it, and cannot change it. `row.work` is null or
`{ state, session }`. The states: `investigating`, `investigated`, `waiting` (for that person to start it),
`in_progress`, `done` and `discarded`; ignore any other. `session` is there only for whoever may open it, and
`ocw.openWork(row)` opens it. `watch` also calls when only this changes. Show it on any list that collects requests, bugs
or improvements, as the example does. It is apart from the status people set themselves.

## What does not exist here

- Internet: no fetch, scripts, fonts, pictures or styles from outside, except connected services as above. Draw with inline SVG, CSS or canvas.
- `localStorage`, cookies, `eval`, `alert`, `confirm`, `prompt`, imports, JSX, frames.
- `onclick="…"` in HTML. Use `addEventListener`.
- Never put a password or key in the page.

## Good habits

- Other people use the app at the same time. Use `watch` for anything on screen, so it follows their changes. Redraw only the list, never a form somebody
  is typing in.
- Catch errors of a write and show `error.message` with `ocw.toast`. A row somebody else changed meanwhile is refused.
- Ask with `ocw.confirm` before deleting.
- Hide or disable what `row.can_change` or `ocw.can_edit` does not allow. Tandem refuses it anyway.
- Load at most 200 rows and page or filter the rest. Use `summary` for totals and charts, never a loop over all rows.
- Labels for every field, buttons at least 40 px tall, no text smaller than 13 px.

## A complete example

An issue list. Copy its shape, not its subject.
