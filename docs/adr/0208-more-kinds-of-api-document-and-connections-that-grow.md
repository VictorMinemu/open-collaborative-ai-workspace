# ADR-0208 · More kinds of API document, and connections that grow by parts

**Status** Accepted. Extends [ADR-0194](0194-a-companys-own-connection-to-any-service.md).

**Date** 2026-12-30

## Context

ADR-0194 lets an agent build a company's own connection from the service's documentation. We read thirty public documents
of well-known services with it. Seventeen gave nothing: they are Swagger 2.0 or OpenAPI 3.2, larger than 4 MiB, or split
over many files. Of the others, some were read but the agent saw only part of the list of actions (272 of 632). And a connection could only be written whole, in one draft, so a service with more actions than fit, or with
one document per area, could not be finished.

## Decision

**Nothing new runs code, and no permission changes.** The definition, its limits, the sealed key field, the person's
confirmation and the outside-content mark are those of ADR-0194. No service has a case of its own.

**Swagger 2.0 and OpenAPI 3.2.** The bounded child translates them. From Swagger 2.0 the address is `schemes` + `host` +
`basePath`, HTTPS only; without a `host` it is the document's own, and the card shows it. What has no equivalent is named
as not included, never guessed.

**A document split over files.** The child cannot reach the network. It answers with the files it lacks for the chosen
actions, and the API fetches them and asks again.

- Every file passes the checks of the document itself: `lib/egress.ts`, public hosts, HTTPS, no redirect, never a key.
- One allowance for the whole reading: 120 files, 16 MiB with the document, 3 hosts, 5 rounds, 20 seconds. A file has
  2 MiB and 4 seconds, and is asked for once more if it fails.
- The address, the kind of sign-in, what it asks for and the place it sends people to come only from the root document. An
  action whose file names another address or another sign-in is left out.
- An action that lacks a file is left out by name. It is never offered in part. Cycles of references end.

**16 MiB, with the same memory.** The child keeps its limits (256 MB of heap, 512 MB in all, 20 seconds, one at a time). A
document that passes them stops the child, not the API, and the answer is `spec_too_large`. At most three documents are
in memory at once in an installation, one for each person; the next is told the reader is busy.

**An index by pages and by the document's own areas.** An area is a tag of the document, or the first part of the path
that tells actions apart. The agent asks for an area or for the next page (`after`), and may take whole areas. The index
is outside content, as before.

**Adding to what is there (`add`).** The API joins the new actions to the draft on the card, to the change that waits for
an answer, or to the saved connection.

- What the connection has does not change: not an action, its name, its address, its sign-in or the read that tries the
  key. An action it already has is counted as such. A document with another address is refused (`other_service`). Where the
  document says which actions take the connection's kind of key, the others are left out. A document that only describes
  other kinds is still read, because the person may have built the connection with a key the document forgets; the agent
  is told which kinds it names.
- The card lists what changes first, then what is new, marks both and says the total that remains. An action whose method,
  path or effect changes through an ordinary new draft is a change, and its name is always in sight, however long the
  list is.
- The card names where the documentation is only when all of it comes from there.
- A company sign-in asks only for the permissions of the actions that stay. A draft joins those of its new actions. A saved
  connection cannot: its accounts have what they were given, so an action that needs another permission is left out by
  name (`other_permission`).
- The action hash covers the whole resulting version. If the connection or the card's draft changed in between, the answer
  is a conflict and the agent starts from what is there now.
- Who may publish a version is unchanged, and a connection still has 200 actions at most.
- The total counts every document that was read, each once. A part is never presented as the whole.

**The card says what a company sign-in asks for.** Each permission is shown by the service's own name, with the document's
words for it as outside text. They are counted, and the list opens to all of them. Those the card did not ask for when
the turn began are marked and always in sight. The words a permission had stay when another document describes it
differently. Names and words count only for the servers that give the permission: a document that signs in somewhere else
adds neither, and a draft that moves the sign-in starts again, with every permission marked. At most 32 are asked for. When a connection names none, the card says that the service decides.

## Consequences

- Of the thirty documents, twenty-five now give a connection in one step (it was thirteen), and two more, split over many
  files, for the actions the agent chooses. Three still give nothing: one of 33 MB, one whose published source has no
  paths, and a list of documents that is not one itself. The table is in the summary of quick task `261231-opd`.
- A very large service is used by areas. Two hundred actions are the limit of one connection.
- A split document whose server is slow gives fewer actions. The card says so and the agent can add the rest later.
- A document that a service splits over thousands of files is read only for the actions the agent chooses.

**Not done.** Bodies sent as a form, which several services use for every change. Paths such as `/{id}.json`. Header
inputs that change with each call. File uploads. Documents over 16 MiB. Starting from Work Zone.
