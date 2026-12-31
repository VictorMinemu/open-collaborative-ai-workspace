# 261230-urw: A required update with no window open

**Problem.** An app opened at login has no window. A required update counted down only in the title bar, which nobody could
see, and "Later" was only there. After the restart the window opened by itself.

**Must hold**

- After an update the app comes back as it was: no window if none was open, and no focus taken from another program.
- A failed update opens the window, because there is something to read. So does a person who opens the app later.
- The tray menu says when the restart comes or what it waits for, with "Later" exactly while the title bar offers it.
- The rules of ADR-0162 (notice, times, what is waited for) do not change.

**Tasks**

1. `update-attempt.ts`: keep whether a window was open. `index.ts`: read it before the first window.
2. `app-update.ts`: the menu lines and "Later".
3. Tests of the real app: no window after an update, the countdown and "Later" with the window closed.
