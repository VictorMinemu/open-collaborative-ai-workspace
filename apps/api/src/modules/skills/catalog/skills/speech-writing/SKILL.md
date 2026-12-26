---
name: speech-writing
description: Writes a speech or talk built on the audience, a single message, a clear structure and spoken rhythm, with a timing per section at a stated words-per-minute rate; use it for keynotes, all-hands talks, toasts and event remarks.
version: 1.0.0
---

# Speech

Produces a speech written to be heard, not read: built for a specific audience around one message, structured so
listeners can follow it, written in a spoken rhythm, and timed section by section at a stated speaking rate.

## When to use

- For keynotes, conference talks, all-hands remarks, award acceptances, toasts, opening and closing remarks at events.
- When a speaker has a time slot and something to say but no script.
- Not for slides: use the presentation outline skill, then this skill for what is said. Not for a recorded video with
  visuals: use the video script skill. For polishing a written text, use the clear writing skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The occasion, the audience (who, how many, what they know and care about) and the time slot.
2. The one thing the audience should think, feel or do afterwards.
3. Who speaks and how they speak (formal or relaxed, comfortable with humour, native language of the audience).
4. Stories, examples or numbers the speaker can use from their own experience.
5. Whether the speaker will read the full text, use notes, or speak with slides.

If the speaker's pace is unknown, use 130 words a minute for a measured, formal delivery and 150 for a relaxed talk, and
state the rate used.

## Method

1. Write the single message as one sentence the audience could repeat to someone else afterwards. If there are three
   messages, choose one and make the others support it.
2. Calculate the word budget: minutes times the speaking rate, then remove about 10 percent for pauses, laughter and
   applause. A ten-minute talk at 130 words a minute is about 1,150 to 1,300 words.
3. Choose a structure listeners can follow without a page: an opening, three main points at most, and a close. Useful
   shapes are problem, insight, action; past, present, future; or a story, its lesson, the ask.
4. Open with something that earns attention in the first 30 seconds: a story, a striking fact, a question, a moment the
   audience shares. Save thanks and housekeeping for a short line after the opening, unless the occasion demands them
   first.
5. Develop each point with one concrete story or example, preferably the speaker's own. Audiences remember stories and
   specific details far longer than abstractions or lists of numbers.
6. Write for the ear: short sentences, everyday words, one idea per sentence, numbers rounded ("almost half" rather
   than "48.7 percent"). Use repetition, groups of three and signposts ("The second thing I learned...") so listeners
   know where they are. Write contractions the speaker naturally uses.
7. Mark delivery: paragraph breaks for breaths, a pause marker after key lines, emphasis on the words that carry the
   meaning. Avoid tongue-twisters and long lists the speaker might stumble over.
8. Close by returning to the opening image or story and restating the message, then one clear ask or thought to leave
   with. Never end on "Any questions?"; take questions before the final line if they are planned.
9. Time each section with the stated rate and adjust until the total fits the slot with a margin of at least
   10 percent. Recommend a read-aloud rehearsal against a timer.

## Quality checks

- [ ] The message is one sentence, and every section supports it.
- [ ] Section timings use a stated words-per-minute rate and fit the slot with at least 10 percent margin.
- [ ] The opening earns attention in the first 30 seconds.
- [ ] There are three main points at most, each with a concrete story or example.
- [ ] Sentences are short and numbers are rounded for listening.
- [ ] The close restates the message and ends on a strong line, not on questions.
- [ ] No story, quote or anecdote is invented and attributed to the speaker or anyone else; gaps are placeholders.

## Output format

```markdown
# ‹Speech title›

**Occasion:** ‹…› · **Audience:** ‹…› · **Slot:** ‹minutes› · **Rate:** ‹words per minute›
**Message:** ‹one sentence›

## Timing
| Section | Words | Time |
|---------|-------|------|
| Opening | ‹n› | ‹m:ss› |
| Point 1 | ‹n› | ‹m:ss› |
| Close | ‹n› | ‹m:ss› |
| **Total** | ‹n› | ‹m:ss› of ‹slot› |

## Script

### Opening
‹Text.› [pause]

### ‹Point 1›
‹Text with ‹speaker's story about …› placeholder where needed.›

### Close
‹Return to the opening; restate the message; final line.›

---
Delivery notes: ‹emphasis, pauses, where slides change›
```
