---
name: video-script
description: Writes a video script with a hook in the first seconds, a clear structure, a two-column table of visuals and audio, a target length and a call to action; use it for explainers, demos, social clips and testimonial edits.
version: 1.0.0
---

# Video script

Produces a script a presenter, editor or animator can work from: a hook in the first seconds, a structure suited to
the format, a two-column table pairing what is seen with what is heard, timings that add up to the target length and
one call to action.

## When to use

- For product explainers, demos, tutorials, short social clips, event openers and edited customer interviews.
- When a video idea exists but nobody has decided what is on screen at each moment.
- Not for a talk delivered live to an audience: use the speech skill. Not for the written post that goes with the
  video: use the social posts skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The purpose and the viewer, and where it will be watched (a social feed, a website, a presentation, a help page).
2. The target length.
3. The single message and the action the viewer should take.
4. Available resources: presenter on camera, voice-over, screen recording, footage, animation, music.
5. Whether viewers will watch with sound off.

If length is unknown, use about 30 seconds for a social clip, 60 to 90 seconds for an explainer and two to five minutes
for a tutorial. Assume sound off for social feeds and plan on-screen text.

## Method

1. Write the single message in one sentence. Everything in the script supports it; anything that does not is cut.
2. Write the hook for the first three to five seconds: show the problem, the result, or a surprising statement; put
   the most visual moment first. Logos, greetings and introductions come later or not at all.
3. Pick a structure that fits the purpose: problem, solution, proof, action for an explainer; promise, steps, result for
   a tutorial; situation, turning point, outcome for a story.
4. Budget the words: spoken narration runs at about 130 to 150 words a minute, so a 60-second video holds roughly 140
   words with room for pauses. Write the timing per section and check the total.
5. Write the two columns together. Visual: shot, screen or graphic, on-screen text (a few words, readable in two
   seconds). Audio: narration or dialogue, music, sound effects. Show and say should reinforce each other, not repeat
   word for word.
6. Write for the ear: short sentences, common words, one idea per line, numbers rounded so they can be heard. Read the
   narration aloud against a timer.
7. For sound-off viewing, make sure the story works from visuals and on-screen text alone, and plan captions.
8. End with one call to action said and shown, and hold the final frame for two or three seconds.
9. Note production details: format and aspect ratio (vertical for most short-video feeds, horizontal for websites and
   presentations), assets needed, and anything that needs permission (music, footage, people on camera).

## Quality checks

- [ ] The first five seconds contain the hook, not a logo or a greeting.
- [ ] Section timings add up to the target length, within about 10 percent.
- [ ] Narration word count fits roughly 130 to 150 words a minute.
- [ ] Every row has both a visual and an audio entry.
- [ ] The story is understandable with the sound off when the video plays in a feed.
- [ ] There is one call to action, both spoken and shown.
- [ ] Assets needing permission are listed.

## Output format

```markdown
# ‹Video title›

**Purpose:** ‹…› · **Viewer:** ‹…› · **Length:** ‹target› · **Format:** ‹aspect ratio›
**Message:** ‹one sentence›

| Time | Visual | Audio |
|------|--------|-------|
| 0:00-0:05 | ‹hook shot›; on-screen text: "‹few words›" | ‹hook line›; ‹music cue› |
| ‹start-end› | ‹shot or graphic› | ‹narration› |
| ‹end› | ‹call to action on screen, held› | ‹call to action spoken› |

**Narration word count:** ‹n› (‹estimated duration›)

## Production notes
- Assets: ‹list›
- Permissions: ‹music, footage, people›
- Captions: ‹yes or no›
```
