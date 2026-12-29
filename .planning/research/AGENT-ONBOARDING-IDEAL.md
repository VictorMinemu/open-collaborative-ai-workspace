# The ideal onboarding for a personal agent (research)

Date: 2026-12-28. Status: research only, no decision taken. Scope: what the first run of an OCW personal agent
should look like so the agent knows what the person does, how it can help, and when to act on its own. Compared at the
end with what OCW ships today (ADR-0062 interview, `onboarding` skill, profile card, `PROFILE.md`).

Sources: four parallel research passes (commercial products, open-source agents, academic studies, interview and
question design). Numbers come from abstracts, docs and vendor pages read on 2026-12-28; anything not checked at the
source is marked *(unverified)*.

---

## 1. What the evidence says

### 1.1 Interview beats form, but only if it is short and pays off early

- **Conversational elicitation gets better information than forms or self-written profiles.** GATE (Li, Tamkin,
  Goodman, Andreas, ICLR 2025, [arXiv 2310.11589](https://arxiv.org/abs/2310.11589)): models that ask open questions
  got more informative preference specs than user-written prompts, with less effort, and surfaced things users had not
  thought of. Xiao et al. (TOCHI 2020, [arXiv 1905.10700](https://arxiv.org/abs/1905.10700)), ~600 people: a chatbot got
  more informative, specific and clear answers than a Qualtrics form. Geiecke & Jaravel ([SSRN](https://papers.ssrn.com/abstract=4974382)):
  AI-led interviews close to an average human expert, more disclosure than an open text box.
- **Probing has a cost.** NORC (Barari et al., Survey Research Methods 2026, [SRM](https://ojs.ub.uni-konstanz.de/srm/article/view/8624)),
  1,800 randomised: richer answers but a slightly worse experience; earlier brief found more drop-outs when probing came
  too early, and a higher cost on mobile.
- **Self-written profiles are vague** ("conversational and direct"): an interview finds patterns people never put into
  words ([Asian Efficiency](https://www.asianefficiency.com/habits/dont-write-your-ai-context-profile-yourself-do-this-instead/)).
- **Ask about the last real instance, not the "typical day".** Contextual inquiry and JTBD switch interviews
  ([NN/g](https://nngroup.com/articles/contextual-inquiry), [jobstobedone.org](https://jobstobedone.org/switch-interview/)):
  summary questions produce generalisations; "walk me through yesterday" produces events. PersonaMem
  ([arXiv 2504.14225](https://arxiv.org/abs/2504.14225)) shows models are worst (30–50 %) at using the person's *current*
  situation, so concrete recent facts are the scarce input.
- **Defer, don't delete.** The one controlled onboarding test found (RevenueCat/Everlove,
  [blog](https://www.revenuecat.com/blog/growth/everlove-onboarding-experiment)): a shorter flow raised completion
  8.6 pts but cut downstream conversion 18 %; net zero. Questions skipped up front should come back just in time.
- **Time to first value matters.** Vendor benchmarks *(directional)*: activation 37.5 % on average, 54.8 % for AI tools
  ([Userpilot](https://userpilot.com/blog/saas-onboarding-benchmarks/)); best-in-class onboarding completion 82 %
  ([Appcues](https://www.appcues.com/blog/product-adoption-benchmarks)).

### 1.2 What the big products do

- **No major vendor runs a first-run interview.** ChatGPT (settings form + memory), Claude (topic memory, per-project,
  import from another assistant), Gemini (Personal Intelligence: per-app opt-in, cites sources), M365 Copilot (custom
  instructions + saved memories), Slackbot ("no set-up required"), Glean, Rovo, Notion (About page + Memories DB), Dust.
- **They infer first and let the person correct.** Glean builds a personal graph (role, projects, collaborators,
  writing preferences) that the user can **view, edit and delete**. Fyxer and Superhuman read recent sent mail and show
  an editable "writing style" text. Granola writes an "agent brief" (role, priorities, people, projects, glossary) after
  ~10 meetings and exposes it over MCP. Moveworks takes role and "new hire" from Workday, not from the user.
- **Proactivity moved from inferred to invited.** OpenAI retired Pulse (overnight inferred cards) in June 2026 for
  **Scheduled tasks** the user asks for, which "notify only when they find something worth reporting"
  ([9to5Mac](https://9to5mac.com/2026/06/17/openai-launches-scheduled-tasks-in-chatgpt-details-here/)). Gemini's Daily
  Brief and Glean's "Plan my day" are explicit features with per-item feedback.
- **What users hate:** silent ingestion with no visible profile (Meta), wrong memories that silently skew answers and
  are hard to remove (ChatGPT), being called by name unprompted ("creepy"), context bleeding between areas of life,
  "memory full" losses, generic "AI salesperson" voice, implicit profiles that cannot be deleted (Rovo).
- **What wins the first minutes:** one concrete result (Fyxer's first draft on day 0, Lindy's "prep my next meeting",
  Gemini's morning brief). Every email product: **never sends without review**.

### 1.3 What open-source agents do

- **OpenClaw** (our cell). Early 2026 `BOOTSTRAP.md` was a "who am I, who are you" ritual (name, vibe, emoji, then
  `USER.md`/`SOUL.md`). The 2026-12-05 rewrite cut it to almost nothing about the user and added the rule now copied
  everywhere: **"The user's request always comes first… run these steps after that work or in a quiet moment, as a
  conversation, not a questionnaire."** `USER.md` is now *directives, not observations*: one line each starting with
  `Always`, `Never` or `Prefer`, replaced in place, 4,000-char budget, "do not turn the file into a dossier". Routing:
  stable preference → `USER.md`, durable fact → `MEMORY.md`, notes → daily files, event-conditioned action → standing
  intent, clock-time action → cron. Proactivity: the old 30-min HEARTBEAT is retired; a new install has one
  **"Proactive check" job, off by default**, idle-only, active hours in the user's zone, owner DM only, `NO_REPLY` when
  nothing matters. Standing intents: keyword-triggered, 24 h cooldown, max 3 fires, 90-day expiry.
- **Daniel Miessler PAI / TELOS.** First run asks **three** things (what to call you, what to call me, what to do
  first) and does the third at once; everything else is recorded as deferred and run later with `/interview setup`.
  TELOS chains Problems → Mission → Goals → Challenges → Strategies → Projects so every project maps to a goal.
  Check-ins are **evidence-grounded** ("opens on the sharpest claim-vs-evidence contradiction"), never a blank "what's
  your mission?"; each section carries `<!-- updated: … -->`; nothing in the profile changes without the person
  ratifying that exact edit; drafted edit offered first as "(Recommended)". Personal material never crosses into a
  company tenant.
- **Hermes Agent (Nous).** First message: **do the task first**, then *offer* (not assume) to build a profile; before
  any lookup in connected accounts, say what it will look at and **get consent for that step**; stop on decline. Private
  "coarse read" of the person used to choose suggestions but **never said out loud**; "presence of an app is not use".
  `USER.md` 1,375 chars with a visible usage gauge; optional `write_approval` stages background writes.
- **nanobot "Dream" consolidation:** tags `[correction] [permanent] [durable] [ephemeral]`; test "would this still be
  useful in a conversation about an unrelated task?"; record standing guidance only if the user adopted it; make a
  skill only from a workflow seen twice; automation rule "never treat a failed check as an all-clear".
- **Letta, LangMem, mem0, Zep:** passive extraction, no confirmation by default; Zep invalidates old facts instead of
  deleting them. Honcho models each peer with deductive vs inductive conclusions.
- **Shared lesson of `/init` (Claude Code, Codex):** the agent drafts the context file, a human reviews it, and it stays
  small because it costs context every turn.

### 1.4 Proactivity: when help helps

- **Models over-interrupt.** ProactiveBench (Lu et al., ICLR 2025, [arXiv 2410.12361](https://arxiv.org/abs/2410.12361)):
  GPT-4o-mini 100 % recall, 35 % precision; even a fine-tuned model reaches only ~66 % F1 at deciding *when* to help.
  The decision to speak needs its own policy and a default of silence.
- **Timing beats volume.** Field study (Kuo et al., IUI 2026, [arXiv 2601.10253](https://arxiv.org/abs/2601.10253)): 52 %
  engagement at workflow boundaries, 62 % dismissal mid-task. CHI 2025 (Chen et al.,
  [arXiv 2410.04596](https://arxiv.org/abs/2410.04596)): proactive help +12–18 % tasks done, 80–90 % preferred it, but
  only about half preferred the *more frequent* variant *(preprint figures)*.
- **Unsolicited help threatens, even as an offer.** Harari & Amir 2025 ([arXiv 2509.09309](https://arxiv.org/abs/2509.09309)),
  N = 761 + 571: unsolicited help (offered or automatic) raised self-threat and lowered adoption; what matters is
  whether the person **invited this kind of help**.
- **Batch.** Fitz et al. 2019 (field RCT, 237 people): notifications batched three times a day improved attention,
  control and well-being; hourly batches did little. Microsoft Work Trend Index 2025: workers are interrupted every
  2 minutes in core hours; an agent adds to a saturated budget.
- **Guidelines** (Amershi et al., CHI 2019): G1/G2 say what it can do and how well; G3 time by context; G8 easy dismissal;
  G10 scope down when in doubt; G12 remember recent interactions; G13 learn from behaviour; G15 granular feedback;
  G17 global controls; G18 announce changes. Horvitz 1999: act / ask / do nothing by expected value.
- **Memory makes models more agreeable and more intrusive.** MIT 2025 ([arXiv 2509.12517](https://arxiv.org/abs/2509.12517)):
  memory profiles raised agreement sycophancy 16–45 %. OP-Bench 2026 ([arXiv 2601.13722](https://arxiv.org/abs/2601.13722)):
  every memory-augmented agent over-personalised (irrelevance, repetition, sycophancy); a relevance re-check cut it 29 %.
  Users notice memory late and feel a loss of control ("AI Never Forgets", CHI 2026; "Ghost of the past", 30/40 never
  noticed writes).
- **Preferences decay in long contexts.** PrefEval (ICLR 2025): stated-preference following < 10 % after 10 turns
  zero-shot. LongMemEval: assistants lose ~30 % across sessions. A short, always-loaded profile beats a large retrieved one.
- **Where help pays.** Stanford "Future of Work with AI Agents" (1,500 workers): automation wanted for low-value,
  repetitive tasks; equal partnership preferred in 47 of 104 occupations. Brynjolfsson et al. (QJE 2025): +34 % for
  novices, ~0 for experts. So the interview must ask **per task** whether to automate or assist, and where the person is
  new.

---

## 2. The ideal onboarding

Principle: **infer → guess → confirm, do real work first, ask only what data cannot show, and agree on proactivity
explicitly.** Target 8–12 minutes, one question per turn, every question skippable, value inside the session.

### 2.0 Entry (the screen in the screenshot)

- With no personal agent, the home is not a yes/no prompt. One clear action, "Set up my agent (≈ 8 min)", plus the
  promise in two lines (Amershi G1/G2): what the agent can do here (chats, Work Zone, connectors, reminders, automations),
  that nothing is saved or sent without the person seeing it, and that any question can be skipped.
- Creating the agent and starting the interview are one step. The person already chose; no second "Shall I create it?".
  Provisioning runs while the first questions happen (the cell is ready in seconds to minutes).
- If the person's first message is a real request, the agent does it first and onboards afterwards (OpenClaw, Hermes,
  PAI).

### 2.1 Silent pre-fill (never asked)

From what OCW already knows, as the person: name, language, time zone, role, teams and leads, Work Zone projects,
connected and available connectors, the current profile on a re-run. Ideal additions: working hours from HR clock
settings or calendar, the person's own recent messages in OCW (style, language, length), board cards assigned to them.
All of it is presented as a one-line confirmation, never as a question.

### 2.2 Optional consented scan ("let me look first")

Offered once, per source, with what will be read and why (Hermes rule): "Can I look at your calendar for the last and
next two weeks and the mail you sent in the last 14 days, to guess how you work? I'll show you what I think and you
correct it." Then the agent states **hypotheses** instead of questions: "You seem to spend Tuesdays and Thursdays with
clients and do the weekly report on Fridays. Right?" This is the strongest pattern in the market (Glean, Fyxer,
Superhuman, Granola) and halves the interview. Rules: never silent, never stored raw, inferred traits never written to
the confirmed profile unless the person confirms them, never read aloud as "I know that you…". In OCW terms the scan
taints the turn: memory writes stop, but the profile card is still allowed because the person reads every line.

### 2.3 The interview (core 8–10 questions, three mandatory)

One question per turn; choice chips (`ocw_ask`) for closed questions; one follow-up at most ("for example, the last
time?"); a one-line recap every 2–3 answers; "skip", "later" and "enough" honoured at once. At ~10 minutes or the first
sign of fatigue, jump to the mandatory three and the card.

| # | Phase | Question (ES / EN) | Notes |
|---|---|---|---|
| 1 | Role and success | "En dos frases: ¿qué haces y cómo se sabe que lo haces bien?" / "In two sentences: what do you do, and how do you know you're doing it well?" | Open with the pre-filled role and team. |
| 2 | Real week | "Piensa en tu último día normal: ¿qué hiciste de principio a fin?" / "Think of your last normal day: walk me through it." | Last instance, not "typical". Skip if the scan answered it. |
| 3 | Recurring work | "¿Qué se repite cada semana o mes sí o sí?" / "What comes back every week or month, no matter what?" | Feeds automation proposals. Stop at 3–5 items. |
| 4 | People | "¿Con quién trabajas más y qué necesitan de ti?" / "Who do you work with most, and what do they need from you?" | Store names by stable id; never personal data about them. |
| 5 | Goals and projects | "¿Qué tiene que haber salido bien dentro de 90 días?" / "What has to have gone well 90 days from now?" | GTD horizon 1–3 / TELOS. Store with a review date. |
| 6 | Drains | "¿Qué te quita tiempo o energía y no debería?" → "¿Qué pasaría si dejaras de hacerlo?" / "What eats time or energy that it shouldn't?" → "What would happen if you just stopped?" | Drucker / Martell audit. One concrete drain is enough for a quick win. |
| 7 | Delegation | "Si mañana tuvieras ayuda, ¿qué le pasarías primero?" / "If you had help tomorrow, what would you hand over first?" | Ask per task: automate, draft for review, or just remind (Hyatt's levels, Stanford). |
| 8 | **Boundaries** (mandatory) | "¿Qué no debo hacer nunca sin preguntarte?" chips: enviar en tu nombre, aceptar reuniones, contactar clientes, compartir archivos, gastar / "What should I never do without asking?" chips: send on your behalf, accept meetings, contact clients, share files, spend money | Anything unstated means "ask first". Preference text only; approvals still decide. |
| 9 | Style | Confirm instead of ask: "Te escribo breve y con la recomendación primero, ¿bien?" / "I'll keep it short and lead with my recommendation. OK?" | Inferred from their own messages. |
| 10 | **Proactivity contract** (mandatory) | "¿Cuándo quieres que te escriba sin pedírmelo?" chips: resumen diario a las 9, solo urgencias, repaso del viernes, nunca / "When should I reach out unprompted?" chips: daily brief at 9, urgent only, Friday wrap-up, never. Then confirm hours: "Fuera de 9–18 (Madrid), silencio salvo urgencias, ¿vale?" | Also: what counts as urgent (who, which topics), max messages a day. |
| 11 | Previous assistant | "¿Usabas otro asistente? Puedo traer lo que sabía." / "Did you use another assistant? I can bring over what it knew." | Import page link (exists today). |
| 12 | **Confirm** (mandatory) | The profile card. "¿Corrijo algo?" / "Anything to fix?" | Saved only on Save. |

Never ask: HR data, health, pay, documents, credentials, other people's private data, personality or values
questionnaires.

### 2.4 The profile (what is always loaded)

Short (≤ 4 KiB), fixed headings, in the person's words, **directives rather than observations** (OpenClaw), each
section with provenance (`stated` / `confirmed`) and `updated: YYYY-MM-DD` (PAI):

1. Who you are: name, how to address you, language, time zone, working and quiet hours.
2. What you do: role, how success is measured, the recurring work.
3. Current focus: 3–5 projects and the 90-day goals they serve, each with a review date.
4. People: key collaborators by stable id and what they need; who is always urgent.
5. Tools you use.
6. How to talk to you: `Always` / `Never` / `Prefer` lines.
7. What I may do on my own / what I always ask first, per action class.
8. Proactivity contract: channel, digest times, what is urgent, quiet hours, daily cap.

Detailed facts go to memory topic files, procedures seen twice become skill drafts, time-based actions become
automations or reminders, event-based ones become watch rules with cooldown and expiry.

### 2.5 First value in the same session

Pick one or two from the answers and the connectors actually available; check access before offering (never promise
what a connector cannot do yet):

1. Triage: the five things waiting on them, using the "always urgent" people, with two drafted replies.
2. Next-meeting brief: attendees, open threads, last decision, one suggested goal.
3. Kill or hand off one drain: turn it into a checklist or skill draft ("next time, narrate it and I'll write the
   procedure").
4. A preview of tomorrow's brief, so the proactivity contract is judged on a real example.
5. A two-week calendar audit: two meetings to drop or decline.
6. A status update draft for their manager from the 90-day goals.
7. A "working with me" README for teammates from boundaries, style and hours.
8. Three test requests: "ask me something I'd have got wrong before".

Then, and only then, skills for their role and up to three proposals (automation for the recurring work, a reminder
for a goal, a connector they named), each confirmed on its card.

### 2.6 Proactivity after day 1

- **Only invited categories.** The contract from question 10 is the whitelist (Harari & Amir).
- **Default silence**, explicit "nothing to report" path; never treat a failed check as all-clear.
- **Digest over push.** Non-urgent items wait for the agreed digest; real-time only for what the person called urgent.
- **Breakpoints, not mid-task.** Not during focus blocks or meetings; outside quiet hours only if urgent.
- **Every proactive item says why** in one line ("because you said X" / "because Y changed") and has one-click
  "less of this" and "stop"; dismissals are remembered and never repeated (G8, G12, G15).
- **Relevance check before using memory** in an unprompted message; never bring up a fact just to show it is
  remembered (OP-Bench).
- **Aim at low-value, repetitive work and at areas where the person is new**; stay reactive in their expertise.
- **Measure net attention saved**, not suggestions accepted: unprompted messages per day, open and act rate, dismiss
  rate, "less of this" clicks, contract changes.

### 2.7 Keep learning

- **Progressive profiling:** each skipped question returns once, just in time, when it first matters.
- **Day 7–14 check-in** (offered in the contract, not imposed): "What did I get wrong this week?" with the drafted
  profile edit first.
- **Evidence-grounded refresh** about every 90 days and on a role or team change: open on the stalest section or the
  clearest contradiction between profile and behaviour; ask only what changed; every edit ratified on the card.
- **Corrections supersede in place**; old facts are invalidated, not stacked.
- **Guard against sycophancy:** as an advisor the agent still challenges plans; the profile shapes form, not
  conclusions.

---

## 3. Gap analysis against OCW today

What OCW ships (ADR-0062, `apps/api/src/modules/skills/system/onboarding/SKILL.md`, `ONBOARDING_LIMITS`):

| Area | Today | Ideal | Gap |
|---|---|---|---|
| Entry | Today page says "Todavía no tienes agente personal. ¿Quieres que prepare uno?"; the person must type "crea mi agente" or "sí", then confirm again; the interview starts in the DM ~5 s after creation | One action that creates the agent and starts the interview in place, with expectations stated | Double confirmation, no promise of what the agent does or how long it takes |
| Real request first | "A real request comes first" rule | Same | Covered |
| Pre-fill | `person_context`: name, zone, role, teams + leads, projects, connectors, current profile; "never ask what it says" | Plus working hours, own message style, assigned cards | Small |
| Consented scan of calendar / mail | None | Per-source, consented, hypotheses to confirm | **Largest gap** in "knowing what the person does" |
| Question count | Max 6 | 8–10 core, 3 mandatory, deferral instead of deletion | Missing topics, not just count |
| Questions | Normal day (abstract), three time sinks, tools, style, autonomy, previous assistant | Last real day, recurring work, people, 90-day goals, drains, per-task delegation, boundaries, proactivity contract, hours | Missing: people, goals, drains, **proactivity contract**, hours, urgent definition |
| Profile sections | 7: who, what, tools, how to talk, on my own, always ask, goals | Add current focus with review dates, people, proactivity contract, hours; directives format; provenance and dates | Missing sections |
| First value | Skills suggestion, then up to three proposals (automation, reminder, connector) | One real result in the session first, then skills and proposals | No actual work done in onboarding |
| Proactivity | Notices, reminders, automations exist, but nothing in onboarding defines when the agent may speak | Explicit contract, digest, quiet hours, daily cap, why-line, "less of this", dismiss memory | **Second largest gap** |
| Refresh | `/profile` only; skill says "do not schedule check-ins"; re-run triggers and dream profile proposals deferred (07.26 deferred items) | Day 7–14 check-in, 90-day and role-change refresh, evidence-grounded, ratified | Deferred work, now with evidence for it |
| Safety rules | No HR or sensitive data, no approval rules from answers, profile only through the card, secrets refused | Same, plus inferred traits never stated or saved unconfirmed, relevance check before using memory | Small |

## 4. Open decisions (for when this becomes a phase)

1. **Consented scan of calendar and sent mail during onboarding.** Recommended: yes, per source, opt-in, hypotheses
   only. Trade-off: biggest gain in accuracy and fewer questions vs a turn tainted by outside content and some privacy
   unease.
2. **Default proactivity.** Recommended: the interview proposes a daily brief at a chosen time plus urgent-only alerts,
   nothing active until the person confirms the automation card. Trade-off: fewer "wow" moments than an on-by-default
   brief, no unsolicited-help backlash.
3. **Refresh cadence.** Recommended: day 7–14 "what did I get wrong?" offered in the contract, then every ~90 days and
   on role or team change, always ratified on the card. Trade-off: a little more interaction vs a profile that goes
   stale.
4. **Profile format.** Recommended: keep the 4 KiB card, add the three missing sections and per-section dates, write
   preferences as `Always` / `Never` / `Prefer`. Trade-off: migration of existing profiles (they stay valid; new
   sections are optional).

---

## 5. Simulated flow: connect everything first, then profile and questions

Spanish, as a member would see it. Fictional data. About 10 minutes.

**Today, no agent.** "Hola, Victor. Puedo preparar tu agente personal. En unos 10 minutos entenderá en qué trabajas y
empezará a quitarte trabajo. Nada se guarda ni se envía sin que lo veas." [Preparar mi agente] [Ahora no]

**Minute 0, connect.** The agent confirms what OCW knows (role, teams, Work Zone projects, time zone) and posts one
"Conocerte" connect card, preselected from the available connectors, each with its read scope stated:
Calendar (4 weeks back, 2 ahead: titles, attendees, length), Gmail (mail *sent* in 30 days), Drive (titles of docs
edited this month), GitHub (own PRs and issues, 30 days), OCW chats (already there), the rest available unticked.
Promise: nothing raw is stored, only what the person confirms. Buttons: [Conectar seleccionados] [Uno a uno]
[Prefiero solo preguntas]. One Google sign-in covers three sources.

**Minute 1–3, analysis as a task.** While it reads (progress line: 61 meetings · 214 sent mails · 38 docs · 27 PRs) it
asks the one thing data cannot say: the 90-day goal.

**Minute 3–5, hypotheses.** Six numbered statements (main work, clients and rhythm, recurring rituals, writing style,
meeting load, key people), each confirmable or correctable; corrections supersede.

**Minute 5–8, the gaps.** Drains (grounded in evidence: "23 mails rescheduling meetings this month"), "what if you
stopped?", per-task delegation chips, boundaries (multi-select, unticked = ask first), proactivity contract (digest
time, what is urgent, quiet hours), style confirmed rather than asked.

**Minute 8–9, profile card** with all eight sections and a review date on the focus. Save / Edit / Not now.

**Minute 9–10, first value.** Today's brief as a preview of tomorrow's (drafts left unsent in Gmail), then the
automation card for the daily brief, one skill draft from the repeated drain, and the day-7 "what did I get wrong?"
check-in offered.

Design notes: the reading turn is tainted, so the agent writes no memory there; only the profile card (read line by
line by the person) carries the result. Connections go through the existing connect cards (sign-in = consent to the
stated audience). Approvals still decide every action; boundaries are preference text. "Prefiero solo preguntas" falls
back to the 10-question interview of § 2.3.

### 5.1 Revision: ask for the tools before proposing connections

The connect card must not assume Google. Minute 0 becomes:

1. **Open question first, voice-friendly:** "¿Qué herramientas usas en tu día a día? Correo, calendario, chat, documentos,
   tareas, CRM… dímelo como te salga." The person answers in their own words ("Outlook, Teams, Jira y SharePoint").
2. **The agent maps the answer to what it can actually connect** (organization catalog, MCP registry mirror, company
   Composio account, keychain) and shows one card grouped by category, pre-ticked from the answer, each with its read
   scope. Tools the organization already offers but the person did not name appear unticked as "¿también usas…?".
3. **Tools it cannot connect yet are said plainly** with the alternative: ask the admin to enable it (one request card,
   existing `connector.add` proposal flow), or skip and learn about that tool by questions. Never a dead end, never a
   promise.
4. **One sign-in per provider** (Microsoft 365 covers Outlook mail, calendar, Teams, OneDrive and SharePoint).
5. If the person names nothing connectable, or prefers not to connect, fall back to the question interview of § 2.3.

---

## 6. Revised flow (2026-12-28, Víctor): tools → connect → read → ask → voice → WhatsApp → last questions → automations

Order agreed with Víctor. Nothing is specific to one person: every rule, voice and follow-up is data the agent proposes
from what it observed and the person edits in their own words.

1. **Tools.** Open question ("¿qué herramientas usas en tu día a día?"), mapped to what OCW can connect (§ 5.1).
2. **Connect everything named.** One card, grouped by provider, read scope stated per source, unavailable tools routed
   to an admin request or to questions.
3. **Read.** Runs as a task (a few minutes) with a progress line; the agent asks the 90-day goal meanwhile.
4. **Day-to-day in detail.** Hypotheses from the data first ("this is what you seem to do"), then text questions only
   on what the data cannot show: why, priorities, drains, what to hand over.
5. **Voice per channel and audience.** From the person's *sent* messages, one short voice per (channel × audience):
   work mail internal, work mail external/clients, Teams/Slack, WhatsApp work, WhatsApp personal if included. Each voice
   is a few descriptors plus one sample sentence the agent writes, confirmed or corrected by the person. Raw messages
   are never stored. Evidence: per-recipient style profiles built from sent mail exist in products (Superhuman, an open
   implementation documented by Greptile for `exo`); single-voice tools (Spark, IONOS) miss audience differences; no
   independent evaluation of internal-vs-external separation was found.
6. **WhatsApp (optional, after the rest).** Link the person's own WhatsApp as a linked device (QR). The person chooses
   scope: all chats, only chosen chats, only work chats (the agent proposes, the person confirms), or none. Read-only by
   default; replies are drafts; sending only on an approval card. Open-source precedent: `lharries/whatsapp-mcp`
   (whatsmeow, personal account, list/read/search chats) and forks adding `READ_ONLY` and a recipient allowlist.
7. **Two or three last questions.** Boundaries (never without asking), proactivity contract (when to write unprompted,
   what is urgent, quiet hours).
8. **Profile card + voices card**, saved only on Save.
9. **Automations and follow-ups to be useful from minute one.** Proposed from observed patterns, each a card the person
   activates, edits or rejects. Shape of a rule (data, not code): *when* (source + condition in natural language, e.g.
   "someone asks me for a new feature on WhatsApp or Teams") → *do* (open a new chat with research / draft a reply /
   remind / add to the digest) → *where* (new agent chat, daily digest, immediate notice) → *limits* (hours, daily cap,
   expiry). Example for Víctor: Nacho asks for a feature on WhatsApp → Alter opens a new chat with research on how the
   feature should work and how other products do it.

### 6.1 What this needs in OCW (design notes, no decision)

- **Personal WhatsApp is a new capability, not ADR-0070.** ADR-0070 is an organization number answering external
  contacts; it discards history and never exposes internal sessions. Reading a member's own chats for their own agent
  needs its own ADR: per-member linked device on the 07.34 worker infrastructure (one container per account, sandboxd,
  egress proxy, sealed credentials), owner-only, chat allowlist, limited history (N days of chosen chats only),
  retention 1–30 days, content treated as outside content (taints the turn), tools decided in the API
  (`list allowed chats`, `read`, `search`, `draft`; send only through an approval card).
- **Risks to state plainly:** Baileys/whatsmeow are unofficial and against WhatsApp's terms; enforcement is
  unpredictable and can restrict or ban the person's own number (reports are mostly vendor blogs, no official 2026
  statement found); read-only use is lower risk than sending. Messages of third parties (Nacho) are processed without
  their consent: minimise, purpose-bound, no raw storage, retention limits. A poisoned npm fork of Baileys has been
  reported: keep the pinned, reviewed install of ADR-0070.
- **Follow-ups map onto automation fan-out (ADR-0039):** one conversation per new matching item through
  `ocw_conversation_open`, deduplicated by a hashed key, each item a tainted turn; research through `ocw_research_*` as a
  long task (ADR-0042). New: a message-arrival source (or a 5-minute poll within the 288 runs/day cap) and rules
  written in natural language.
- **Voices conflict with today's skill** ("do not try to learn or imitate their writing style") and ADR-0065 keeps
  style input separate: a confirmed voices file per agent and person needs its own decision.

Sources (§ 6): [lharries/whatsapp-mcp](https://cdn.jsdelivr.net/gh/lharries/whatsapp-mcp@main/README.md),
[betoxf fork (read-only, allowlist)](https://lobehub.com/mcp/betoxf-whatsapp-mcp),
[sealjay/mcp-whatsapp](https://pkg.go.dev/github.com/sealjay/mcp-whatsapp),
[ban risk overview (vendor)](https://kraya-blog-platform.vercel.app/whatsapp-automation-ban-risk),
[developer guide (vendor)](https://whatsapp.checkleaked.cc/blog/avoid-whatsapp-ban),
[per-recipient style profiles (exo)](https://www.greptile.com/grepository/ankitvgupta/exo/docs/memory-and-writing-style-context),
[Superhuman per-recipient style](https://superhuman.com/agents/email-assistant),
[Spark single style](https://sparkmailapp.com/help/spark-ai/my-writing-style-for-spark-ai),
[Fyxer voice](https://www.fyxer.com/blog/how-fyxer-learns-your-voice).
