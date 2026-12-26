---
name: social-posts
description: Adapts one idea into native posts for each social network, each with a fitting length, a hook, a call to action and a note for the visual; use it when announcing or sharing something across several networks.
version: 1.0.0
---

# Social posts

Produces one post per network from a single idea, each written for how people use that network: its own length, a
hook in the first line, one call to action and a note for whoever makes the visual.

## When to use

- When an article, launch, event, result or opinion needs to go out on several social networks.
- When the team copies the same text everywhere and gets little response.
- Not for a month of planned content: use the content calendar skill first. Not for paid ads with strict character
  limits and policy checks: use the ad copy skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The idea or source material (article, announcement, data point, event).
2. The networks to cover, described by type if needed: a professional network, an image-first network, a short-video
   network, a short-text network, a community forum, a messaging channel.
3. The goal: awareness, clicks, sign-ups, replies, event attendance.
4. Whether the account speaks as the company or as a person.
5. Brand voice rules and any words to avoid.

If the networks are not given, write for a professional network and one short-text network, and offer more.

## Method

1. Reduce the idea to one sentence and one reason the audience should care now. If you cannot, the idea is not ready
   to post.
2. Write the hook first for each network: the opening line decides whether anyone reads on. Strong hooks state a
   specific result, a surprising number, a clear opinion or a problem the reader recognises. Avoid starting with the
   company's name or with "We are excited".
3. Adapt length and structure to each network:
   - Professional network: 600 to 1,300 characters, short lines, a personal or practical angle, the link in the text or
     the first comment as the team prefers.
   - Short-text network: under 280 characters, one point; a thread of three to six posts if the idea needs steps.
   - Image-first network: a caption of one to three short paragraphs; the visual carries the message; the call to
     action points to the profile or the link in bio rather than an inline link.
   - Short-video network: a caption under 150 characters; the script matters more (use the video script skill).
   - Community forum: a useful, non-promotional post that answers a question; disclose any affiliation.
4. Use one call to action per post, matched to the goal: comment, save, share, read, register. Asking for everything
   gets nothing.
5. Write a visual note for each post: format (single image, carousel, short video, chart), what it shows, text on the
   image (six words or fewer), and alt text for accessibility.
6. Add hashtags only where the network uses them for discovery, two to five, specific rather than generic. Never
   invent account handles; leave ‹mention: partner› placeholders for tags.
7. Read each post on its own: it must make sense to someone who never saw the other versions.

## Quality checks

- [ ] Every post opens with a hook that does not start with the company name.
- [ ] Each post respects the length and conventions of its network.
- [ ] Each post has exactly one call to action.
- [ ] Every post has a visual note with alt text.
- [ ] No handle, real account or person is named unless the person supplied it; mentions are placeholders.
- [ ] Claims and numbers match the source material.

## Output format

```markdown
**Idea:** ‹one sentence› · **Goal:** ‹goal›

## ‹Network type›
‹Post text›

- Call to action: ‹action›
- Visual: ‹format, what it shows, on-image text›
- Alt text: ‹description›
- Hashtags: ‹two to five, or none›
- Characters: ‹n›

## ‹Next network type›
‹…›

---
Placeholders to fill: ‹links, mentions›
```
