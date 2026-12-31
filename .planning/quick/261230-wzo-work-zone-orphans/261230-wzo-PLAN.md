# 261230-wzo: What a dead agent leaves behind is ended

**Problem.** In a folder without Git, a CLI whose daemon is killed goes on alone and keeps calling the model, and a command
whose CLI dies stays. In a repository a CLI that dies leaves its turn "running" until the command ends by itself.

**Must hold** (ADR-0209)

- The rule of Stop: what the cut turn started ends, what earlier turns left stays.
- Only what is proven to be ours is ended: pid with its start time, or the mark. A reused pid is never touched.
- Notes are read when the daemon starts, before any session. A slow or broken one holds up nobody else.
- In doubt nothing is ended and the session goes on, with one sentence. Two CLIs never work for one session.
- `singleton.ts`, `checkout-binding.ts` and `native/` do not change.
- A late end of an earlier delivery keeps the tools of the running message.

**Tasks**

1. `cli-notes.ts`: the note, the shared round, the cleaning at the start, the admission of a session.
2. `turn-processes.ts`, `cli-run.ts`, both adapters: a CLI that dies by itself, in a folder and in a repository.
3. `daemon.ts`: clean before admitting, block or say it once.
4. Server: the new start code is tried again later; the late end in `link.ts`.
5. `orphans.test.ts`, `stop.test.ts`: every case with the real CLIs, red first.
6. Cost with one and with ten turns.
