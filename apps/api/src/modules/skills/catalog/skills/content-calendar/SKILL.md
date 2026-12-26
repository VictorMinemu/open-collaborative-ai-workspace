---
name: content-calendar
description: Builds a content calendar with themes, formats, channels, cadence and owners, laid out as a dated table the team can work from; use it when planning a month or a quarter of content.
version: 1.0.0
---

# Content calendar

Produces a dated plan of what the team publishes, where, in what format and who owns each piece, organised around a few
themes and a cadence the team can actually sustain.

## When to use

- When planning a month or a quarter of articles, posts, newsletters, videos or podcasts.
- When content is published reactively and the team wants a rhythm, or when several people publish on shared channels.
- Not for the overall marketing strategy and budget: use the marketing plan skill. Not for writing a single piece: use
  the blog post, social posts, newsletter or video script skill once the calendar names it.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The period, the channels in use and the goal of the content (reach, leads, education, retention, hiring).
2. Who produces content and how many hours a week they have.
3. Fixed dates: launches, events, seasons, holidays in the audience's countries.
4. Content that already exists and could be reused or updated.
5. Topics the audience asks about (sales questions, support tickets, search terms).

If capacity is unknown, assume one substantial piece and three short ones a week for a small team, and say so.

## Method

1. Choose three to five themes (content pillars) that sit where the audience's questions meet what the company can
   speak about with authority. Each theme should support a goal; a theme nobody can tie to a goal is dropped.
2. Set the cadence from capacity, not ambition. Estimate production time per format (a long article often takes six to
   ten hours with review, a short post under one, a short video three to five) and fill no more than about 80 percent
   of available hours, leaving room for reactive pieces.
3. Plan in a hub-and-spoke pattern: one substantial piece per theme cycle (article, guide, webinar, video), then
   derivative pieces cut from it for other channels. This multiplies reach without multiplying research.
4. Place fixed dates first, then the hub pieces two to three weeks before the moments they support, then the
   derivatives, then evergreen fillers. Balance themes across weeks so no theme disappears for a month.
5. Match format to channel: depth on owned channels (blog, newsletter), short and native on social networks, demos and
   explanations on video. Do not post the same text everywhere; adapt it.
6. Give every row one owner, a status and two dates: draft due and publish date. Leave at least two working days
   between draft and publish for review.
7. Add a measure per channel (opens, reads, saves, sign-ups) and a monthly review where underperforming formats are cut
   and strong pieces are repurposed or updated.

## Quality checks

- [ ] Every theme ties to a stated goal.
- [ ] Planned hours fit within about 80 percent of the team's stated capacity.
- [ ] Each row has a date, channel, format, theme, owner and status.
- [ ] Draft dates sit at least two working days before publish dates.
- [ ] Hub pieces precede the launches and events they support.
- [ ] No theme is absent for more than four consecutive weeks unless intended.
- [ ] Holidays and fixed dates in the audience's countries are respected.

## Output format

```markdown
# Content calendar - ‹period›

## Themes
| Theme | Goal it supports | Example topics |
|-------|------------------|----------------|

## Cadence
| Channel | Format | Frequency | Hours per piece |
|---------|--------|-----------|-----------------|
Capacity used: ‹hours planned› of ‹hours available›

## Calendar
| Publish date | Draft due | Channel | Format | Theme | Title or topic | Hub or derivative | Owner | Status |
|--------------|-----------|---------|--------|-------|----------------|-------------------|-------|--------|

## Fixed dates
- ‹date›: ‹event, launch or holiday›

## Measures and review
‹Metric per channel; monthly review date.›
```
