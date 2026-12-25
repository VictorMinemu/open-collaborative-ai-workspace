# Keep the Work Zone on screen while a device or the connection drops

Every `device.updated` on the organization stream (a device going online or offline) and every realtime
interruption reset the cached session and device lists. A reset list has no data, so the sidebar, the home,
the project page and Sessions by person fell back to skeletons or to the empty state. During an interruption
nothing asked for the list again until the socket reopened. Introduced by `0eaccc0c3`.

1. Failing tests: rows stay in the cache through a device update, an interruption and an access event.
2. Presence and connection changes refresh the lists in place. Actions on the rows are withdrawn while the
   connection is down.
3. An access change (units, rules, team projects, own membership) also keeps the rows, without their actions,
   until the replacement read. If that read fails, the rows leave (fail closed). A refusal always clears them.
4. Losing the organization or personal topic counts as an access change. Signing out or changing account still
   clears at once.
5. Browser proof on the isolated stack: no skeleton during a device drop or a network cut.
